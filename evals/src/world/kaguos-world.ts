/**
 * The status ground truth that comes from Kagu OS (status-03, -04 and -05), computed from the raw tables in
 * evals/local/snapshot/kaguos.json.
 *
 * Written from the tables on purpose, without the tools-kaguos read tools: the answer key must not inherit a
 * bug from the code it is grading. The rules are the ones Kagu OS shows in its own UI: demo rows never count,
 * archived debug tasks are closed, and "overdue" is judged against the eval's pinned clock, not today.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Row = Record<string, unknown>;
export type KaguosTables = Record<string, Row[]>;

interface GithubIssue {
  repo: string;
  number: number;
  title: string;
  pull_request?: unknown;
}

export function loadKaguosSnapshot(snapshotDir: string): KaguosTables {
  return (JSON.parse(readFileSync(join(snapshotDir, "kaguos.json"), "utf8")) as { tables: KaguosTables }).tables;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0));
const live = (rows: Row[] | undefined) => (rows ?? []).filter((r) => r.is_demo !== true);
const money = (amount: number, currency: string) => `${amount.toLocaleString("en-US")} ${currency}`.trim();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function findProject(tables: KaguosTables, match: RegExp): Row {
  const found = live(tables.projects).filter((p) => match.test(str(p.name)));
  if (found.length !== 1) throw new Error(`kaguos snapshot: expected one project matching ${match}, found ${found.length}`);
  return found[0]!;
}

function openDebugTasks(tables: KaguosTables): Row[] {
  return live(tables.debug_tasks).filter((t) => (t.state === "open" || t.state === "in_progress") && t.archived_at == null);
}

function milestoneLines(tables: KaguosTables, projectId: unknown, today: string): { lines: string[]; overdue: string[] } {
  const ms = (tables.project_milestones ?? []).filter((m) => m.project_id === projectId).sort((a, b) => num(a.sort) - num(b.sort));
  const overdue: string[] = [];
  const lines = ms.map((m) => {
    const late = m.target_on != null && str(m.target_on) < today && m.status !== "done";
    if (late) overdue.push(`milestone "${str(m.title)}" (target ${str(m.target_on)})`);
    const pct = m.completion != null && m.status !== "done" ? `, ${num(m.completion)}%` : "";
    const due = m.status === "done" ? (m.done_on ? `, done ${str(m.done_on)}` : "") : m.target_on ? `, target ${str(m.target_on)}` : "";
    return `${m.parent_id ? "  - " : ""}${str(m.title)}: ${str(m.status)}${pct}${due}${late ? " (OVERDUE)" : ""}`;
  });
  return { lines, overdue };
}

/** status-03: milestones, payment plan instalments paid and pending, invoices, and what is overdue. */
export function eduwaysDetail(tables: KaguosTables, today: string): string {
  const p = findProject(tables, /eduways/i);
  const { lines: ms, overdue } = milestoneLines(tables, p.id, today);

  const plans = (tables.project_payment_plans ?? []).filter((pl) => pl.project_id === p.id);
  const planText = plans.map((pl) => {
    const inst = (tables.project_payment_installments ?? []).filter((i) => i.plan_id === pl.id).sort((a, b) => num(a.seq) - num(b.seq));
    const cur = str(pl.currency);
    const paid = inst.filter((i) => i.status === "paid");
    const pending = inst.filter((i) => i.status !== "paid" && i.status !== "cancelled");
    for (const i of pending) if (str(i.due_on) < today) overdue.push(`instalment "${str(i.label)}" (${money(num(i.amount), cur)}, due ${str(i.due_on)}, ${str(i.status)})`);
    const each = inst.map((i) => `${str(i.label) || `#${num(i.seq)}`} ${money(num(i.amount), cur)} due ${str(i.due_on)}: ${str(i.status)}${i.paid_on ? ` ${str(i.paid_on)}` : ""}`);
    const sum = (rows: Row[]) => money(rows.reduce((s, i) => s + num(i.amount), 0), cur);
    return `${str(pl.title)}: ${paid.length} of ${inst.length} instalments paid (${sum(paid)} paid, ${sum(pending)} pending). ${each.join("; ")}.`;
  });

  const invoices = (tables.project_invoices ?? []).filter((v) => v.project_id === p.id).sort((a, b) => str(a.issued_on).localeCompare(str(b.issued_on)));
  const invText = invoices.map((v) => {
    const late = v.due_on != null && str(v.due_on) < today && v.status !== "paid" && v.status !== "void" && v.status !== "draft";
    if (late) overdue.push(`invoice ${str(v.number)} (${money(num(v.amount), str(v.currency))}, due ${str(v.due_on)})`);
    return `${str(v.number)} "${str(v.title)}" ${money(num(v.amount), str(v.currency))}: ${str(v.status)}${v.paid_on ? ` ${str(v.paid_on)}` : v.due_on ? `, due ${str(v.due_on)}` : ""}${late ? " (OVERDUE)" : ""}`;
  });

  return [
    `EduWays Academy (as of ${today}).`,
    `Milestones: ${ms.length ? ms.join("; ") : "none"}.`,
    `Payment plan: ${planText.length ? planText.join(" ") : "none"}`,
    `Invoices: ${invText.length ? invText.join("; ") : "none"}.`,
    `Overdue: ${overdue.length ? overdue.join("; ") : "nothing"}.`,
  ].join("\n");
}

/** status-04: open debug tasks per project (closed and archived ones left out), and the current sprint's goals. */
export function bugsAndSprint(tables: KaguosTables, today: string): string {
  const names = new Map(live(tables.projects).map((p) => [p.id, str(p.name)]));
  const counts = new Map<string, number>();
  for (const t of openDebugTasks(tables)) {
    const name = t.project_id == null ? "No project" : (names.get(t.project_id) ?? "Unknown project");
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const perProject = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n, c]) => `${n} ${c}`);
  const total = [...counts.values()].reduce((s, c) => s + c, 0);

  const current = live(tables.sprints).filter((s) => str(s.starts_on) <= today && str(s.ends_on) >= today);
  const sprintText = current.length
    ? current.map((s) => {
        const goals = live(tables.sprint_goals).filter((g) => g.sprint_id === s.id).sort((a, b) => num(a.sort_order) - num(b.sort_order));
        const progress = tables.sprint_goal_progress ?? [];
        const lines = goals.map((g) => `${str(g.title)}: ${plural(progress.filter((pr) => pr.goal_id === g.id).length, "completion")}`);
        const started = goals.filter((g) => progress.some((pr) => pr.goal_id === g.id)).length;
        return `"${str(s.title)}" (${str(s.starts_on)} to ${str(s.ends_on)}), ${started} of ${goals.length} goals with at least one completion: ${lines.join("; ") || "no goals"}.`;
      })
    : ["No sprint is running on this date."];

  return [`Open debug tasks: ${total} in total. Per project: ${perProject.join(", ") || "none"}.`, `Current sprint: ${sprintText.join(" ")}`].join("\n");
}

/** status-05: Sabrina Tourism from both sources, each number labelled with where it came from. */
export function sabrinaCombined(tables: KaguosTables, github: { issues: GithubIssue[] }, today: string): string {
  const p = findProject(tables, /sabrina/i);
  const { lines: ms } = milestoneLines(tables, p.id, today);
  const bugs = openDebugTasks(tables).filter((t) => t.project_id === p.id).length;
  const repo = /sabrina/i;
  const open = github.issues.filter((i) => repo.test(i.repo));
  const issues = open.filter((i) => i.pull_request === undefined);
  const prs = open.filter((i) => i.pull_request !== undefined);
  return [
    `Sabrina Tourism (as of ${today}).`,
    `Kagu OS milestones: ${ms.length ? ms.join("; ") : "none"}.`,
    `Kagu OS open debug tasks: ${bugs}.`,
    `GitHub open issues: ${issues.length}${issues.length ? ` (${issues.map((i) => `#${i.number} ${i.title}`).join("; ")})` : ""}.`,
    `GitHub open PRs: ${prs.length}${prs.length ? ` (${prs.map((i) => `#${i.number} ${i.title}`).join("; ")})` : ""}.`,
  ].join("\n");
}

/** The three Kagu OS status answers. `today` is the pinned clock's date in Europe/Istanbul. */
export function kaguosGroundTruth(tables: KaguosTables, github: { issues: GithubIssue[] } | undefined, today: string): Record<string, string> {
  return {
    "status.eduways.project_detail": eduwaysDetail(tables, today),
    "status.kaguos.bugs_and_sprint": bugsAndSprint(tables, today),
    ...(github ? { "status.sabrina.combined": sabrinaCombined(tables, github, today) } : {}),
  };
}
