import { FileMemoryStore } from "@future-agi/omega-memory";
import { readJson, writeJsonAtomic } from "./util/json.js";

export const QUEUE_TAG = "nightshift-dependency-queue";
const SCOPE = "global";

/**
 * The dependency queue, persisted through `@future-agi/omega-memory`'s
 * `FileMemoryStore` and mirrored to a plain JSON file for people and reports.
 *
 * One memory record holds the entire ordered queue. That makes each state
 * transition a single `put`/`update` on one record, so a crash can never leave
 * half the queue updated. The memory record is the source of truth; the JSON
 * mirror is rewritten atomically after each transition.
 */
export class DependencyQueue {
  constructor({ memoryFile, mirrorFile = null, store = undefined }) {
    if (!store && !memoryFile) throw new Error("DependencyQueue needs a memoryFile or a store");
    this.memoryFile = memoryFile ?? null;
    this.mirrorFile = mirrorFile;
    this.store = store ?? new FileMemoryStore(memoryFile, { encryption: false });
    this.record = null;
    this.state = { version: 1, updatedAt: null, items: [] };
  }

  async load() {
    const records = await this.store.list(SCOPE);
    const matching = records.filter((r) => Array.isArray(r.tags) && r.tags.includes(QUEUE_TAG));
    if (matching.length > 0) {
      matching.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
      this.record = matching[matching.length - 1];
      this.state = this.#parse(this.record);
    } else {
      // A crash after writing the mirror but before the memory record survived
      // would be unusual (memory is written first); trust whichever is newer.
      const mirror = this.mirrorFile ? readJson(this.mirrorFile, null) : null;
      this.record = null;
      this.state = mirror && Array.isArray(mirror.items)
        ? { version: 1, updatedAt: mirror.updatedAt ?? null, items: mirror.items }
        : { version: 1, updatedAt: null, items: [] };
      if (this.state.items.length > 0) await this.#persist();
    }
    return this.state;
  }

  #parse(record) {
    try {
      const parsed = JSON.parse(record.content);
      return {
        version: 1,
        updatedAt: parsed.updatedAt ?? record.updatedAt ?? null,
        items: Array.isArray(parsed.items) ? parsed.items : []
      };
    } catch {
      return { version: 1, updatedAt: record.updatedAt ?? null, items: [] };
    }
  }

  async #persist() {
    this.state = { ...this.state, updatedAt: new Date().toISOString() };
    const content = JSON.stringify({ version: 1, updatedAt: this.state.updatedAt, items: this.state.items });
    const counts = this.summary();
    const metadata = {
      kind: "nightshift.dependency-queue",
      total: counts.total,
      pending: counts.pending,
      inProgress: counts.inProgress,
      passed: counts.passed,
      failed: counts.failed
    };
    if (this.record) {
      this.record = await this.store.update(this.record.id, { content, metadata });
    } else {
      this.record = await this.store.put({
        kind: "procedural",
        scope: SCOPE,
        content,
        tags: [QUEUE_TAG, "nightshift"],
        importance: 0.8,
        metadata
      });
    }
    if (this.mirrorFile) {
      writeJsonAtomic(this.mirrorFile, { version: 1, updatedAt: this.state.updatedAt, items: this.state.items });
    }
    return this.state;
  }

  /**
   * Seed the queue from a fresh Scout scan. Packages that already reached a
   * terminal state keep that state across rescans, so a restart never clears
   * finished work. New packages are added as `pending` in priority order.
   */
  async seed(scannedItems) {
    const prior = new Map(this.state.items.map((i) => [i.name, i]));
    const merged = scannedItems.map((item) => {
      const old = prior.get(item.name);
      if (old && (old.status === "passed" || old.status === "failed")) {
        return {
          ...item,
          status: old.status,
          attempts: old.attempts ?? item.attempts ?? 0,
          branch: old.branch ?? item.branch ?? null,
          commit: old.commit ?? null,
          failureCode: old.failureCode ?? null,
          failureReason: old.failureReason ?? null,
          finishedAt: old.finishedAt ?? null
        };
      }
      return { status: "pending", attempts: 0, ...item };
    });
    // Keep terminal history for packages that no longer appear in the scan.
    for (const old of this.state.items) {
      if (!merged.some((m) => m.name === old.name) && (old.status === "passed" || old.status === "failed")) {
        merged.push(old);
      }
    }
    this.state = { version: 1, updatedAt: this.state.updatedAt, items: merged };
    await this.#persist();
    return this.state;
  }

  get items() {
    return this.state.items;
  }

  /** Next package that is pending, or one left in_progress by a crash. */
  nextPending() {
    return this.state.items.find((i) => i.status === "pending" || i.status === "in_progress") ?? null;
  }

  item(name) {
    return this.state.items.find((i) => i.name === name) ?? null;
  }

  async update(name, patch) {
    const index = this.state.items.findIndex((i) => i.name === name);
    if (index === -1) throw new Error(`DependencyQueue: unknown package "${name}"`);
    this.state.items[index] = {
      ...this.state.items[index],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    await this.#persist();
    return this.state.items[index];
  }

  async markPassed(name, patch = {}) {
    return this.update(name, { ...patch, status: "passed", finishedAt: new Date().toISOString() });
  }

  async markFailed(name, { failureCode, failureReason, ...patch } = {}) {
    return this.update(name, {
      ...patch,
      status: "failed",
      failureCode: failureCode ?? patch.failureCode ?? "unknown",
      failureReason: failureReason ?? patch.failureReason ?? null,
      finishedAt: new Date().toISOString()
    });
  }

  async markPending(name, patch = {}) {
    return this.update(name, { ...patch, status: "pending" });
  }

  async markInProgress(name, patch = {}) {
    const existing = this.item(name);
    // Idempotent: resuming an item that is already in progress must not
    // inflate the attempt counter.
    const attempts = existing?.status === "in_progress" ? existing.attempts ?? 1 : (existing?.attempts ?? 0) + 1;
    return this.update(name, {
      ...patch,
      status: "in_progress",
      attempts,
      startedAt: existing?.startedAt ?? new Date().toISOString()
    });
  }

  summary() {
    const items = this.state.items;
    return {
      total: items.length,
      pending: items.filter((i) => i.status === "pending").length,
      inProgress: items.filter((i) => i.status === "in_progress").length,
      passed: items.filter((i) => i.status === "passed").length,
      failed: items.filter((i) => i.status === "failed").length
    };
  }

  counts() {
    return this.summary();
  }
}
