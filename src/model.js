import { ChatCompletionsCompatibleProvider } from "@future-agi/omega-core";

/**
 * A deterministic, local ModelProvider that drives Omega agent steps without
 * an external LLM. Each stage agent has exactly one capability tool. On the
 * user turn the policy model calls that tool; when the tool result comes back
 * it replies with a short summary of the tool's JSON result.
 *
 * This keeps the workflow fully functional (and unit-testable) offline while
 * still running through Omega's real agent loop: the runtime executes the
 * tool, records `toolResults`, and workflow edges branch on them.
 */
export class PolicyModelProvider {
  constructor({ id = "nightshift-policy", clock = () => new Date() } = {}) {
    this.id = id;
    this.supports = ["text"];
    this.billing = "free";
    this.clock = clock;
    this.requests = [];
  }

  async generate(request) {
    this.requests.push(request);
    const messages = request.messages ?? [];
    const last = messages.at(-1);
    const tool = request.tools?.[0];

    if (!tool) {
      return { content: "No capability tool was offered to this stage." };
    }

    if (last?.role === "tool") {
      return { content: summarizeToolResult(last.content) };
    }

    // A tool message earlier in the conversation means the tool already ran
    // (for example after a retry); answer instead of calling it twice.
    if (messages.some((m) => m.role === "tool")) {
      const toolMessage = messages.findLast((m) => m.role === "tool");
      return { content: summarizeToolResult(toolMessage.content) };
    }

    return {
      content: "",
      toolCalls: [
        {
          id: `policy_call_${this.requests.length}`,
          name: tool.name,
          arguments: {}
        }
      ]
    };
  }
}

function summarizeToolResult(content) {
  if (typeof content !== "string") return JSON.stringify(content ?? null);
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object") {
      const message = parsed.message ?? parsed.summary;
      if (typeof message === "string") return message;
    }
  } catch {
    // plain text tool result
  }
  return content;
}

/**
 * Build the model provider for a run.
 *
 *   NIGHTSHIFT_MODEL_PROVIDER=policy (default)  deterministic local policy
 *   NIGHTSHIFT_MODEL_PROVIDER=openai-compatible uses NIGHTSHIFT_MODEL_BASE_URL,
 *     NIGHTSHIFT_MODEL_NAME and NIGHTSHIFT_MODEL_API_KEY (falls back to the
 *     OMEGA_MODEL_* variables already used by the installed Omega packages).
 */
export function buildModelProvider({ config, fetchImpl = globalThis.fetch } = {}) {
  if (config.modelProvider === "openai-compatible") {
    if (!config.modelBaseUrl || !config.modelName) {
      throw new Error("NIGHTSHIFT_MODEL_PROVIDER=openai-compatible needs NIGHTSHIFT_MODEL_BASE_URL and NIGHTSHIFT_MODEL_NAME");
    }
    const provider = new ChatCompletionsCompatibleProvider({
      id: "nightshift-llm",
      model: config.modelName,
      baseUrl: config.modelBaseUrl,
      apiKey: config.modelApiKey,
      ...(fetchImpl ? { fetch: fetchImpl } : {})
    });
    return provider;
  }
  return new PolicyModelProvider();
}
