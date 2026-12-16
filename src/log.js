import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Append-only structured log. One JSON object per line, so `jq` can read it and
 * a crash can never corrupt earlier lines. Timestamps come from an injectable
 * clock, which keeps tests deterministic.
 */
export class NightLog {
  constructor({ file, clock = () => new Date(), alsoConsole = false, minLevel = "info", sink = undefined }) {
    this.file = file;
    this.clock = clock;
    this.alsoConsole = alsoConsole;
    this.minLevel = LEVELS[minLevel] ?? LEVELS.info;
    this.sink = sink;
    this.memory = [];
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  write(level, stage, message, data = undefined) {
    if ((LEVELS[level] ?? LEVELS.info) < this.minLevel) return undefined;
    const entry = {
      ts: this.clock().toISOString(),
      level,
      stage,
      message,
      ...(data === undefined ? {} : { data })
    };
    this.memory.push(entry);
    if (this.file) appendFileSync(this.file, `${JSON.stringify(entry)}\n`, "utf8");
    if (this.sink) this.sink(entry);
    if (this.alsoConsole) {
      const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
      stream.write(`[${entry.ts}] ${level.toUpperCase()} ${stage}: ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}\n`);
    }
    return entry;
  }

  debug(stage, message, data) { return this.write("debug", stage, message, data); }
  info(stage, message, data) { return this.write("info", stage, message, data); }
  warn(stage, message, data) { return this.write("warn", stage, message, data); }
  error(stage, message, data) { return this.write("error", stage, message, data); }

  /** Entries written by this instance, in order. */
  entries() {
    return [...this.memory];
  }

  exists() {
    return Boolean(this.file && existsSync(this.file));
  }
}
