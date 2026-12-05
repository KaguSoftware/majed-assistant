import type { Draft, DraftStatus } from "./contract.js";

export interface DraftExpectation {
  status: DraftStatus;
  /** When set, the change only applies if the payload is still this one. */
  payloadHash?: string;
}

/**
 * Where drafts live. Drafts can quote private messages, so the real store is
 * the local SQLite file (apps/brain), never Supabase.
 */
export interface DraftStore {
  insert(draft: Draft): Promise<void>;
  get(id: string): Promise<Draft | undefined>;
  list(filter?: { status?: DraftStatus }): Promise<Draft[]>;
  /**
   * Compare-and-set. Applies `patch` only if the draft still matches
   * `expect`, and returns the updated draft; otherwise returns undefined and
   * changes nothing. This is what makes an approval single-use.
   */
  transition(id: string, expect: DraftExpectation, patch: Partial<Draft>): Promise<Draft | undefined>;
}

/** For tests and for running without a database. */
export class InMemoryDraftStore implements DraftStore {
  private readonly drafts = new Map<string, Draft>();

  async insert(draft: Draft): Promise<void> {
    if (this.drafts.has(draft.id)) throw new Error(`draft ${draft.id} already exists`);
    this.drafts.set(draft.id, structuredClone(draft));
  }

  async get(id: string): Promise<Draft | undefined> {
    const draft = this.drafts.get(id);
    return draft ? structuredClone(draft) : undefined;
  }

  async list(filter?: { status?: DraftStatus }): Promise<Draft[]> {
    return [...this.drafts.values()]
      .filter((d) => !filter?.status || d.status === filter.status)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((d) => structuredClone(d));
  }

  async transition(id: string, expect: DraftExpectation, patch: Partial<Draft>): Promise<Draft | undefined> {
    const current = this.drafts.get(id);
    if (!current || current.status !== expect.status) return undefined;
    if (expect.payloadHash !== undefined && current.payloadHash !== expect.payloadHash) return undefined;
    const next = { ...current, ...structuredClone(patch), id: current.id };
    this.drafts.set(id, next);
    return structuredClone(next);
  }
}
