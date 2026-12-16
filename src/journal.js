import { createHash } from "node:crypto";
import { readJson, writeJsonAtomic } from "./util/json.js";

/**
 * A durable journal of side-effecting operations, so a resumed run skips work
 * that already finished instead of repeating it.
 *
 * Omega's own `AgentWorkflowRunner.resume` re-runs the node that was in flight
 * when the process died. That is the right default for a workflow step, but
 * "upgrade a dependency with a coding agent" is expensive and not safe to
 * repeat blindly. Each expensive operation is split into journaled sub-steps,
 * keyed by a deterministic hash of what it is about to do. If a sub-step is
 * `done`, its stored result is returned and the operation does not run again.
 *
 * Entries are written `started` before the operation begins and `done` after
 * it returns. A `started` entry without `done` means the process died during
 * that sub-step: on resume only that sub-step runs again.
 */
export class StepJournal {
  constructor({ store = new Map(), clock = () => new Date(), file = undefined } = {}) {
    this.store = store;
    this.clock = clock;
    this.file = file;
    if (file) {
      const saved = readJson(file, null);
      for (const entry of saved?.entries ?? []) {
        if (entry && typeof entry.key === "string") this.store.set(entry.key, entry);
      }
    }
  }

  static key(...parts) {
    return createHash("sha256").update(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join("\u0000")).digest("hex").slice(0, 32);
  }

  /** Persist the whole journal atomically. Called after every transition. */
  persist() {
    if (!this.file) return;
    writeJsonAtomic(this.file, this.snapshot());
  }

  get(key) {
    return this.store.get(key);
  }

  begin(key, meta = {}) {
    const entry = {
      key,
      status: "started",
      startedAt: this.clock().toISOString(),
      ...meta
    };
    this.store.set(key, entry);
    this.persist();
    return entry;
  }

  complete(key, result, meta = {}) {
    const entry = {
      ...(this.store.get(key) ?? { key, startedAt: this.clock().toISOString() }),
      ...meta,
      status: "done",
      finishedAt: this.clock().toISOString(),
      result
    };
    this.store.set(key, entry);
    this.persist();
    return entry;
  }

  fail(key, error, meta = {}) {
    const entry = {
      ...(this.store.get(key) ?? { key, startedAt: this.clock().toISOString() }),
      ...meta,
      status: "failed",
      finishedAt: this.clock().toISOString(),
      error: typeof error === "string" ? error : error?.message ?? String(error)
    };
    this.store.set(key, entry);
    this.persist();
    return entry;
  }

  /**
   * Run `fn` once for `key`; return the stored result on later calls.
   * `fn`'s return value is recorded as `done`. If it throws, the entry is
   * recorded `failed` and the error is rethrown.
   */
  async runOnce(key, fn, { meta = {} } = {}) {
    const existing = this.store.get(key);
    if (existing?.status === "done") {
      return { value: existing.result, cached: true, entry: existing };
    }
    this.begin(key, meta);
    try {
      const value = await fn();
      const entry = this.complete(key, value, meta);
      return { value, cached: false, entry };
    } catch (error) {
      this.fail(key, error, meta);
      throw error;
    }
  }

  /** Run `fn`, recording its return value as the result even when it reports failure. */
  async record(key, fn, { meta = {} } = {}) {
    const existing = this.store.get(key);
    if (existing?.status === "done") {
      return { value: existing.result, cached: true, entry: existing };
    }
    this.begin(key, meta);
    try {
      const value = await fn();
      const entry = this.complete(key, value, meta);
      return { value, cached: false, entry };
    } catch (error) {
      const entry = this.fail(key, error, meta);
      return { value: undefined, cached: false, entry, error };
    }
  }

  snapshot() {
    return { version: 1, entries: [...this.store.values()] };
  }

  entries() {
    return [...this.store.values()];
  }

  findDone(prefix) {
    return this.entries().filter((e) => e.status === "done" && typeof e.key === "string" && String(e.meta?.name ?? "").startsWith(prefix));
  }

  static fromSnapshot(snapshot, options = {}) {
    const journal = new StepJournal(options);
    for (const entry of snapshot?.entries ?? []) journal.store.set(entry.key, entry);
    return journal;
  }
}

/** Run a journaled operation and report whether it was served from the journal. */
export async function journaled(journal, key, meta, fn) {
  const { value, cached } = await journal.runOnce(key, fn, { meta });
  return { value, cached };
}
