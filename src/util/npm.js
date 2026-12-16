/**
 * Parse JSON emitted by npm commands. `npm audit` and `npm outdated` are
 * supposed to print only JSON, but npm can prepend a notice banner on some
 * versions, so fall back to slicing from the first `{` to the last `}`.
 */
export function parseNpmJson(stdout) {
  if (typeof stdout !== "string") return undefined;
  const text = stdout.trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
