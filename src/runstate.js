import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./util/json.js";
import { CheckpointStore } from "./checkpoint.js";

/**
 * Per-run, non-Omega bookkeeping that must survive a crash alongside Omega's
 * workflow checkpoint: the run identity, processed package list, and the
 * current package context. Written atomically on every change.
 */
export class RunStateStore {
  constructor({ file, clock = () => new Date() }) {
    this.file = file;
    this.clock = clock;
    this.state = this.#defaults();
  }

  #defaults() {
    return {
      runId: null,
      startedAt: null,
      status: "not_started",
      sourceRepo: null,
      workspaceRepo: null,
      baseBranch: null,
      processed: [],
      current: null,
      finishedAt: null,
      stopReason: null
    };
  }

  load() {
    const saved = readJson(this.file, null);
    if (saved && typeof saved === "object" && saved.version === 1 && saved.state) {
      this.state = { ...this.#defaults(), ...saved.state };
    }
    return this.state;
  }

  exists() {
    return readJson(this.file, null)?.version === 1;
  }

  save() {
    writeJsonAtomic(this.file, { version: 1, updatedAt: this.clock().toISOString(), state: this.state });
    return this.state;
  }

  startFresh({ runId, sourceRepo, workspaceRepo, baseBranch }) {
    this.state = {
      ...this.#defaults(),
      runId,
      startedAt: this.clock().toISOString(),
      status: "running",
      sourceRepo,
      workspaceRepo,
      baseBranch
    };
    return this.save();
  }

  async update(patch) {
    this.state = { ...this.state, ...patch };
    return this.save();
  }
}

/** Load or create the checkpoint store wrapper for a run. */
export function createCheckpointStore({ config, clock }) {
  return new CheckpointStore({ file: config.paths.checkpointFile, clock });
}

/**
 * First-run vs resume decision. A run is resumable when a checkpoint and a run
 * state both exist and were not explicitly reset. Nothing else is required:
 * the journal and queue are read by the stages themselves.
 */
export function detectResume(config) {
  const checkpoint = readJson(config.paths.checkpointFile, null);
  const runState = readJson(config.paths.runStateFile, null);
  if (!checkpoint?.checkpoint || !runState?.state) return { resumable: false, checkpoint: null, runState: null };
  if (checkpoint.checkpoint.phase === "finished") return { resumable: false, checkpoint, runState: runState.state, completed: true };
  return { resumable: true, checkpoint, runState: runState.state };
}

export { join };
