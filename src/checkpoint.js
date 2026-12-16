import { readJson, writeJsonAtomic } from "./util/json.js";

/**
 * A tiny wrapper around the workflow's checkpoint file. Omega's runner emits a
 * complete checkpoint after each superstep; `save` persists it with temp-file
 * + atomic rename, so a SIGKILL during a write leaves the previous checkpoint
 * intact.
 */
export class CheckpointStore {
  constructor({ file, clock = () => new Date(), logger = null }) {
    this.file = file;
    this.clock = clock;
    this.logger = logger;
  }

  load() {
    const saved = readJson(this.file, null);
    if (!saved || typeof saved !== "object" || !saved.checkpoint) return null;
    return saved;
  }

  save(checkpoint, { workflowRunId, workflowId } = {}) {
    const record = {
      workflowId: workflowId ?? checkpoint.workflowId ?? null,
      workflowRunId: workflowRunId ?? null,
      savedAt: this.clock().toISOString(),
      checkpoint
    };
    writeJsonAtomic(this.file, record);
    this.logger?.info?.("checkpoint", `saved ${checkpoint.phase} checkpoint at superstep ${checkpoint.superstep}`, {
      next: checkpoint.nextNodeIds,
      completed: checkpoint.completedNodeIds
    });
    return record;
  }
}
