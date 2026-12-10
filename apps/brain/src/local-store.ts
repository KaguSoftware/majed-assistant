/**
 * The local SQLite file. Everything with full text lives here and only here:
 * requests, answers, tool inputs and outputs, drafts. The cloud log gets
 * references (see cloud-log.ts).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DraftSchema,
  ModelSchema,
  type Draft,
  type DraftExpectation,
  type DraftStatus,
  type DraftStore,
  type Model,
} from "@assistant/mcp-server";
import { z } from "zod";

const SCHEMA = `
create table if not exists conversations (
  id text primary key,
  user_id text not null,
  created_at text not null,
  private integer not null default 0,
  -- JSON array of outside sources read anywhere in this conversation.
  tainted_by text not null default '[]'
);
create table if not exists turns (
  id text primary key,
  conversation_id text not null references conversations(id),
  user_id text not null,
  created_at text not null,
  finished_at text,
  model text not null,
  route_reason text not null,
  request text not null,
  answer text,
  stop_reason text,
  private integer not null default 0,
  tool_calls integer not null default 0,
  duration_ms integer,
  cost_usd real
);
create index if not exists turns_by_conversation on turns(conversation_id, created_at);
create table if not exists tool_calls (
  id integer primary key autoincrement,
  turn_id text not null,
  created_at text not null,
  tool text not null,
  ok integer not null,
  error_code text,
  privacy text not null,
  input text not null,
  output text not null,
  duration_ms integer not null
);
create table if not exists drafts (
  id text primary key,
  status text not null,
  created_at text not null,
  data text not null
);
create table if not exists draft_events (
  id integer primary key autoincrement,
  draft_id text not null,
  type text not null,
  at text not null,
  by_user text,
  conversation_id text,
  data text not null
);
create index if not exists draft_events_by_conversation on draft_events(conversation_id, at);
create table if not exists voice_session (
  user_id text primary key,
  conversation_id text not null,
  last_at text not null
);
create table if not exists feedback (
  id integer primary key autoincrement,
  turn_id text not null,
  user_id text not null,
  rating text not null,
  note text,
  created_at text not null
);
create table if not exists claude_usage (
  id integer primary key autoincrement,
  day text not null,
  at text not null,
  turn_id text not null,
  cost_usd real not null
);
create table if not exists cloud_outbox (
  id integer primary key autoincrement,
  created_at text not null,
  row text not null,
  sent_at text
);
`;

const ConversationRow = z.object({
  id: z.string(),
  user_id: z.string(),
  private: z.number(),
  tainted_by: z.string().transform((s) => z.array(z.string()).catch([]).parse(JSON.parse(s))),
});
const CONVERSATION_SELECT = "select id, user_id, private, tainted_by from conversations where id = ?";

const TurnRow = z.object({
  id: z.string(),
  conversation_id: z.string(),
  user_id: z.string(),
  created_at: z.string(),
  model: ModelSchema,
  request: z.string(),
  answer: z.string().nullable(),
  stop_reason: z.string().nullable(),
  private: z.number(),
});

export interface StoredTurn {
  id: string;
  conversationId: string;
  userId: string;
  createdAt: string;
  model: Model;
  request: string;
  answer: string | null;
  stopReason: string | null;
  private: boolean;
}

export class ConversationOwnerError extends Error {
  constructor() {
    super("This conversation belongs to someone else.");
    this.name = "ConversationOwnerError";
  }
}

export class LocalStore {
  readonly drafts: DraftStore;
  private readonly db: DatabaseSync;

  /** `file` is a path, or ":memory:" for tests. */
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("pragma journal_mode = wal; pragma foreign_keys = on;");
    this.db.exec(SCHEMA);
    // Added after the first release: when live voice recorded what was actually heard of the answer.
    const columns = z.array(z.object({ name: z.string() }).loose()).parse(this.db.prepare("pragma table_info(turns)").all());
    if (!columns.some((c) => c.name === "spoken_at")) this.db.exec("alter table turns add column spoken_at text");
    // Everything a turn streamed, including text before a tool call. Local only: live voice checks spoken text against it.
    if (!columns.some((c) => c.name === "streamed")) this.db.exec("alter table turns add column streamed text");
    this.drafts = new SqliteDraftStore(this.db);
  }

  close(): void {
    this.db.close();
  }

  // ── Conversations and turns ───────────────────────────────────────────────

  /** Creates the conversation if new. Refuses one that belongs to another user. */
  openConversation(id: string, userId: string, now: string): { private: boolean; taintedBy: string[] } {
    this.db
      .prepare("insert or ignore into conversations (id, user_id, created_at) values (?, ?, ?)")
      .run(id, userId, now);
    const row = ConversationRow.parse(this.db.prepare(CONVERSATION_SELECT).get(id));
    if (row.user_id !== userId) throw new ConversationOwnerError();
    return { private: row.private === 1, taintedBy: row.tainted_by };
  }

  /**
   * Once a conversation has touched private text, it stays private; once it
   * has read an outside source, every later draft in it names that source.
   */
  updateConversation(id: string, change: { private: boolean; taintedBy: string[] }): void {
    this.db
      .prepare("update conversations set private = max(private, ?), tainted_by = ? where id = ?")
      .run(change.private ? 1 : 0, JSON.stringify([...new Set(change.taintedBy)].sort()), id);
  }

  /** Drafts of a conversation that reached a final decision after `since`. */
  decidedDrafts(conversationId: string, since: string): Draft[] {
    return z
      .array(z.object({ data: z.string() }))
      .parse(
        this.db
          .prepare(
            "select data from draft_events where conversation_id = ? and at > ? and type in ('draft_executed', 'draft_failed', 'draft_cancelled') order by id",
          )
          .all(conversationId, since),
      )
      .map((row) => DraftSchema.parse(JSON.parse(row.data)));
  }

  startTurn(turn: {
    id: string;
    conversationId: string;
    userId: string;
    createdAt: string;
    model: Model;
    routeReason: string;
    request: string;
  }): void {
    this.db
      .prepare(
        "insert into turns (id, conversation_id, user_id, created_at, model, route_reason, request) values (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(turn.id, turn.conversationId, turn.userId, turn.createdAt, turn.model, turn.routeReason, turn.request);
  }

  finishTurn(turn: {
    id: string;
    finishedAt: string;
    answer: string;
    stopReason: string;
    private: boolean;
    toolCalls: number;
    durationMs: number;
    costUsd: number | undefined;
  }): void {
    this.db
      .prepare(
        "update turns set finished_at = ?, answer = ?, stop_reason = ?, private = ?, tool_calls = ?, duration_ms = ?, cost_usd = ? where id = ?",
      )
      .run(
        turn.finishedAt,
        turn.answer,
        turn.stopReason,
        turn.private ? 1 : 0,
        turn.toolCalls,
        turn.durationMs,
        turn.costUsd ?? null,
        turn.id,
      );
  }

  getTurn(id: string): StoredTurn | undefined {
    const row = this.db.prepare(`${TURN_SELECT} where id = ?`).get(id);
    return row ? toTurn(row) : undefined;
  }

  /** What the spoken-text route checks before shortening a turn. Local only. */
  spokenCandidate(id: string): { conversationId: string; userId: string; answer: string | null; streamed: string | null; stopReason: string | null; finishedAt: string | null; spokenAt: string | null } | undefined {
    const row = this.db.prepare("select conversation_id, user_id, answer, streamed, stop_reason, finished_at, spoken_at from turns where id = ?").get(id);
    if (!row) return undefined;
    const r = z
      .object({
        conversation_id: z.string(),
        user_id: z.string(),
        answer: z.string().nullable(),
        streamed: z.string().nullable(),
        stop_reason: z.string().nullable(),
        finished_at: z.string().nullable(),
        spoken_at: z.string().nullable(),
      })
      .parse(row);
    return { conversationId: r.conversation_id, userId: r.user_id, answer: r.answer, streamed: r.streamed, stopReason: r.stop_reason, finishedAt: r.finished_at, spokenAt: r.spoken_at };
  }

  /** Keeps everything a turn streamed, for checking live voice's spoken text. Local only, never in the cloud log. */
  setStreamed(id: string, streamed: string): void {
    this.db.prepare("update turns set streamed = ? where id = ?").run(streamed, id);
  }

  /** The newest finished turn of a conversation. */
  latestTurnId(conversationId: string): string | undefined {
    const row = this.db
      .prepare("select id from turns where conversation_id = ? and finished_at is not null order by created_at desc, rowid desc limit 1")
      .get(conversationId);
    return row ? z.object({ id: z.string() }).parse(row).id : undefined;
  }

  /**
   * Shortens a turn's answer to what was actually heard and marks it interrupted. Only the answer, the
   * stop reason and when it was recorded change, and only the first time: false if it was already recorded.
   */
  recordSpoken(id: string, answer: string, at: string): boolean {
    const result = this.db
      .prepare("update turns set answer = ?, stop_reason = 'interrupted', spoken_at = ? where id = ? and spoken_at is null and finished_at is not null")
      .run(answer, at, id);
    return Number(result.changes) === 1;
  }

  /** Finished turns of a conversation, oldest first. `limit` keeps the newest ones. */
  turns(conversationId: string, limit = 200): StoredTurn[] {
    return this.db
      .prepare(`${TURN_SELECT} where conversation_id = ? and finished_at is not null order by created_at desc, rowid desc limit ?`)
      .all(conversationId, limit)
      .map(toTurn)
      .reverse();
  }

  /** The newest finished requests of one user across all conversations, newest first. Local only. */
  recentRequests(userId: string, limit = 50): Array<{ createdAt: string; request: string }> {
    return z
      .array(z.object({ created_at: z.string(), request: z.string() }))
      .parse(
        this.db
          .prepare("select created_at, request from turns where user_id = ? and finished_at is not null order by created_at desc, rowid desc limit ?")
          .all(userId, limit),
      )
      .map((r) => ({ createdAt: r.created_at, request: r.request }));
  }

  conversationOwner(id: string): string | undefined {
    const row = this.db.prepare(CONVERSATION_SELECT).get(id);
    return row ? ConversationRow.parse(row).user_id : undefined;
  }

  // ── Tool calls, draft events, feedback ────────────────────────────────────

  recordToolCall(call: {
    turnId: string;
    at: string;
    tool: string;
    ok: boolean;
    errorCode: string | undefined;
    privacy: string;
    input: unknown;
    output: unknown;
    durationMs: number;
  }): void {
    this.db
      .prepare(
        "insert into tool_calls (turn_id, created_at, tool, ok, error_code, privacy, input, output, duration_ms) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        call.turnId,
        call.at,
        call.tool,
        call.ok ? 1 : 0,
        call.errorCode ?? null,
        call.privacy,
        JSON.stringify(call.input ?? null),
        JSON.stringify(call.output ?? null),
        call.durationMs,
      );
  }

  /** Edits, approvals and rejections, with the full draft. Later: training pairs. */
  recordDraftEvent(event: { draftId: string; type: string; at: string; byUser: string | undefined; draft: Draft }): void {
    this.db
      .prepare("insert into draft_events (draft_id, type, at, by_user, conversation_id, data) values (?, ?, ?, ?, ?, ?)")
      .run(
        event.draftId,
        event.type,
        event.at,
        event.byUser ?? null,
        event.draft.createdBy.conversationId,
        JSON.stringify(event.draft),
      );
  }

  addFeedback(feedback: { turnId: string; userId: string; rating: "up" | "down"; note: string | undefined; at: string }): void {
    this.db
      .prepare("insert into feedback (turn_id, user_id, rating, note, created_at) values (?, ?, ?, ?, ?)")
      .run(feedback.turnId, feedback.userId, feedback.rating, feedback.note ?? null, feedback.at);
  }

  /**
   * My conversations that have at least one finished turn, newest first. `query` matches what I asked or what
   * was answered, anywhere in the conversation. Local only, read through the brain's API by me.
   */
  listConversations(userId: string, options: { limit: number; query?: string | undefined }): Array<{ id: string; title: string; lastRequest: string; startedAt: string; lastAt: string; turns: number }> {
    const like = options.query ? `%${options.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
    const rows = this.db
      .prepare(
        `select t.conversation_id as id,
                min(t.created_at) as started_at,
                max(t.created_at) as last_at,
                count(*) as turns,
                (select request from turns f where f.conversation_id = t.conversation_id and f.finished_at is not null order by f.created_at, f.rowid limit 1) as first_request,
                (select request from turns l where l.conversation_id = t.conversation_id and l.finished_at is not null order by l.created_at desc, l.rowid desc limit 1) as last_request
           from turns t
          where t.user_id = ? and t.finished_at is not null
            ${like ? `and t.conversation_id in (select conversation_id from turns where user_id = ? and (request like ? escape '\\' or answer like ? escape '\\'))` : ""}
          group by t.conversation_id
          order by last_at desc
          limit ?`,
      )
      .all(...(like ? [userId, userId, like, like, options.limit] : [userId, options.limit]));
    const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);
    return rows.map((r) => {
      const row = r as { id: string; started_at: string; last_at: string; turns: number; first_request: string; last_request: string };
      return { id: row.id, title: clip(row.first_request.replace(/\s+/g, " ").trim(), 80), lastRequest: clip(row.last_request.replace(/\s+/g, " ").trim(), 120), startedAt: row.started_at, lastAt: row.last_at, turns: Number(row.turns) };
    });
  }

  /** The conversation voice questions continue, and when I last spoke in it. */
  voiceSession(userId: string): { conversationId: string; lastAt: string } | undefined {
    const row = this.db.prepare("select conversation_id, last_at from voice_session where user_id = ?").get(userId) as { conversation_id: string; last_at: string } | undefined;
    return row ? { conversationId: row.conversation_id, lastAt: row.last_at } : undefined;
  }

  setVoiceSession(userId: string, conversationId: string, at: string): void {
    this.db
      .prepare("insert into voice_session (user_id, conversation_id, last_at) values (?, ?, ?) on conflict(user_id) do update set conversation_id = excluded.conversation_id, last_at = excluded.last_at")
      .run(userId, conversationId, at);
  }

  clearVoiceSession(userId: string): void {
    this.db.prepare("delete from voice_session where user_id = ?").run(userId);
  }

  /** Every feedback row of one user, oldest first. Local only: for training pairs and the feedback sweep. */
  feedback(userId: string): Array<{ turnId: string; rating: string; note: string | null; createdAt: string }> {
    return this.db
      .prepare("select turn_id, rating, note, created_at from feedback where user_id = ? order by created_at, id")
      .all(userId)
      .map((r) => {
        const row = r as { turn_id: string; rating: string; note: string | null; created_at: string };
        return { turnId: row.turn_id, rating: row.rating, note: row.note, createdAt: row.created_at };
      });
  }

  /** Every finished turn of one user, oldest first, with the turn before it in the same conversation. For the feedback sweep. */
  allTurnsWithPrevious(userId: string): Array<{ turn: StoredTurn; previous: StoredTurn | undefined }> {
    const rows = this.db
      .prepare(`${TURN_SELECT} where user_id = ? and finished_at is not null order by conversation_id, created_at, rowid`)
      .all(userId)
      .map(toTurn);
    return rows.map((turn, i) => {
      const before = rows[i - 1];
      return { turn, previous: before && before.conversationId === turn.conversationId ? before : undefined };
    });
  }

  // ── Claude usage ──────────────────────────────────────────────────────────

  /** Returns the run's row id, for `setClaudeRunCost` when it ends. */
  recordClaudeRun(run: { day: string; at: string; turnId: string; costUsd: number }): number {
    const result = this.db
      .prepare("insert into claude_usage (day, at, turn_id, cost_usd) values (?, ?, ?, ?)")
      .run(run.day, run.at, run.turnId, run.costUsd);
    return Number(result.lastInsertRowid);
  }

  setClaudeRunCost(id: number, costUsd: number): void {
    this.db.prepare("update claude_usage set cost_usd = ? where id = ?").run(costUsd, id);
  }

  claudeUsage(day: string): { runs: number; costUsd: number } {
    const row = z
      .object({ runs: z.number(), cost: z.number() })
      .parse(this.db.prepare("select count(*) as runs, coalesce(sum(cost_usd), 0) as cost from claude_usage where day = ?").get(day));
    return { runs: row.runs, costUsd: row.cost };
  }

  // ── Cloud outbox ──────────────────────────────────────────────────────────

  enqueueCloud(row: unknown, now: string): void {
    this.db.prepare("insert into cloud_outbox (created_at, row) values (?, ?)").run(now, JSON.stringify(row));
  }

  pendingCloud(limit = 100): Array<{ id: number; row: unknown }> {
    return z
      .array(z.object({ id: z.number(), row: z.string() }))
      .parse(this.db.prepare("select id, row from cloud_outbox where sent_at is null order by id limit ?").all(limit))
      .map((r) => ({ id: r.id, row: JSON.parse(r.row) as unknown }));
  }

  markCloudSent(ids: number[], now: string): void {
    const stmt = this.db.prepare("update cloud_outbox set sent_at = ? where id = ?");
    for (const id of ids) stmt.run(now, id);
  }
}

const TURN_SELECT =
  "select id, conversation_id, user_id, created_at, model, request, answer, stop_reason, private from turns";

function toTurn(raw: unknown): StoredTurn {
  const row = TurnRow.parse(raw);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    userId: row.user_id,
    createdAt: row.created_at,
    model: row.model,
    request: row.request,
    answer: row.answer,
    stopReason: row.stop_reason,
    private: row.private === 1,
  };
}

const DraftRow = z.object({ data: z.string() });

class SqliteDraftStore implements DraftStore {
  constructor(private readonly db: DatabaseSync) {}

  async insert(draft: Draft): Promise<void> {
    this.db
      .prepare("insert into drafts (id, status, created_at, data) values (?, ?, ?, ?)")
      .run(draft.id, draft.status, draft.createdAt, JSON.stringify(draft));
  }

  async get(id: string): Promise<Draft | undefined> {
    return this.read(id);
  }

  async list(filter?: { status?: DraftStatus }): Promise<Draft[]> {
    const rows = filter?.status
      ? this.db.prepare("select data from drafts where status = ? order by created_at, rowid").all(filter.status)
      : this.db.prepare("select data from drafts order by created_at, rowid").all();
    return rows.map(parseDraft);
  }

  async transition(id: string, expect: DraftExpectation, patch: Partial<Draft>): Promise<Draft | undefined> {
    // node:sqlite is synchronous, so nothing can run between this read and write.
    const current = this.read(id);
    if (!current || current.status !== expect.status) return undefined;
    if (expect.payloadHash !== undefined && current.payloadHash !== expect.payloadHash) return undefined;
    const next = DraftSchema.parse({ ...current, ...patch, id: current.id });
    const changed = this.db
      .prepare("update drafts set status = ?, data = ? where id = ? and status = ?")
      .run(next.status, JSON.stringify(next), id, expect.status);
    return Number(changed.changes) === 1 ? next : undefined;
  }

  private read(id: string): Draft | undefined {
    const row = this.db.prepare("select data from drafts where id = ?").get(id);
    return row ? parseDraft(row) : undefined;
  }
}

function parseDraft(raw: unknown): Draft {
  return DraftSchema.parse(JSON.parse(DraftRow.parse(raw).data));
}
