import { join } from "node:path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

/** One line per event, append-only. A truncation on crash loses at most the tail. */
export class JsonlFile {
  constructor(file) {
    this.file = file;
  }

  ensure() {
    mkdirSync(join(this.file, ".."), { recursive: true });
  }

  append(record) {
    this.ensure();
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, "utf8");
  }

  readAll() {
    if (!existsSync(this.file)) return [];
    const out = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn final line from a crash is skipped rather than fatal.
      }
    }
    return out;
  }

  replace(records) {
    this.ensure();
    writeFileSync(this.file, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""), "utf8");
  }
}
