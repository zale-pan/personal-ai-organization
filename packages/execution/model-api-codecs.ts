import { isPlainObject } from "./codex-protocol.ts";

export type ModelApiBackendId = "openai-api" | "deepseek-api";

export const OPENAI_OFFICIAL_BASE_URL = "https://api.openai.com/v1";
export const DEEPSEEK_OFFICIAL_BASE_URL = "https://api.deepseek.com";

export interface ModelApiToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ParsedModelToolCall {
  callId: string;
  name: string;
  rawArguments: string;
  rawItem: unknown;
}

export interface ParsedModelResponse {
  providerRequestId: string | null;
  actualModel: string | null;
  actualEffort: string | null;
  toolCalls: ParsedModelToolCall[];
  assistantText: string;
  assistantTurnItem: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
}

export function resolveModelApiEndpoint(
  backend: ModelApiBackendId,
  baseUrlOverride?: string | null,
): { url: string; origin: string } {
  const defaultBase = backend === "openai-api" ? OPENAI_OFFICIAL_BASE_URL : DEEPSEEK_OFFICIAL_BASE_URL;
  const rawBase = (baseUrlOverride ?? "").trim() || defaultBase;
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new Error(`invalid ${backend} base URL '${rawBase}'`);
  }
  const isLoopback =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`disallowed ${backend} URL protocol '${parsed.protocol}'`);
  }
  if (!baseUrlOverride) {
    const expectedOrigin = new URL(defaultBase).origin;
    if (parsed.origin !== expectedOrigin) {
      throw new Error(`${backend} destination must match official origin '${expectedOrigin}'`);
    }
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const suffix = backend === "openai-api" ? "/responses" : "/chat/completions";
  const url = `${parsed.origin}${trimmedPath}${suffix}`;
  return { url, origin: parsed.origin };
}

export function buildOpenAiResponsesRequest(opts: {
  model: string;
  effort: string | null;
  inputItems: unknown[];
  tools: ModelApiToolDefinition[];
  maxOutputTokens?: number;
}): Record<string, unknown> {
  const maxOut = Math.min(Math.max(1, Math.floor(opts.maxOutputTokens ?? 1024)), 1024);
  return {
    model: opts.model,
    input: opts.inputItems,
    tools: opts.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    })),
    max_output_tokens: maxOut,
    reasoning: { effort: opts.effort ?? "low" },
    store: false,
  };
}

export function parseOpenAiResponsesPayload(raw: unknown): ParsedModelResponse {
  if (!isPlainObject(raw)) {
    throw new Error("OpenAI Responses payload is not a JSON object");
  }
  if (!Array.isArray(raw.output)) {
    throw new Error("OpenAI Responses payload missing 'output' array");
  }
  const providerRequestId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
  const actualModel = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null;
  const reasoningObj = isPlainObject(raw.reasoning) ? raw.reasoning : null;
  const actualEffort =
    reasoningObj && typeof reasoningObj.effort === "string" && reasoningObj.effort.trim()
      ? reasoningObj.effort.trim()
      : null;

  const toolCalls: ParsedModelToolCall[] = [];
  const textParts: string[] = [];

  for (const item of raw.output) {
    if (!isPlainObject(item)) {
      throw new Error("OpenAI Responses output item is not an object");
    }
    if (item.type === "function_call") {
      const callId = typeof item.call_id === "string" ? item.call_id.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!callId) {
        throw new Error("OpenAI Responses function_call missing 'call_id'");
      }
      if (!name) {
        throw new Error("OpenAI Responses function_call missing 'name'");
      }
      if (typeof item.arguments !== "string") {
        throw new Error(`OpenAI Responses function_call '${callId}' missing string 'arguments'`);
      }
      toolCalls.push({
        callId,
        name,
        rawArguments: item.arguments,
        rawItem: item,
      });
    } else if (item.type === "message") {
      if (typeof item.content === "string") {
        textParts.push(item.content);
      } else if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isPlainObject(part) && typeof part.text === "string") {
            textParts.push(part.text);
          }
        }
      }
    }
  }

  const usageObj = isPlainObject(raw.usage) ? raw.usage : null;
  const inputTokens = usageObj && typeof usageObj.input_tokens === "number" ? usageObj.input_tokens : null;
  const outputTokens = usageObj && typeof usageObj.output_tokens === "number" ? usageObj.output_tokens : null;

  const assistantText = textParts.join("\n").trim();
  if (toolCalls.length === 0 && !assistantText) {
    throw new Error("OpenAI Responses payload contained neither valid assistant text nor valid tool calls");
  }

  return {
    providerRequestId,
    actualModel,
    actualEffort,
    toolCalls,
    assistantText,
    assistantTurnItem: raw.output,
    inputTokens,
    outputTokens,
  };
}

export function buildDeepSeekChatRequest(opts: {
  model: string;
  messages: unknown[];
  tools: ModelApiToolDefinition[];
  maxOutputTokens?: number;
}): Record<string, unknown> {
  const maxOut = Math.min(Math.max(1, Math.floor(opts.maxOutputTokens ?? 1024)), 1024);
  return {
    model: opts.model,
    messages: opts.messages,
    tools: opts.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    })),
    max_tokens: maxOut,
    thinking: { type: "disabled" },
    stream: false,
  };
}

export function parseDeepSeekChatPayload(raw: unknown): ParsedModelResponse {
  if (!isPlainObject(raw)) {
    throw new Error("DeepSeek Chat Completions payload is not a JSON object");
  }
  if (!Array.isArray(raw.choices) || raw.choices.length === 0 || !isPlainObject(raw.choices[0])) {
    throw new Error("DeepSeek Chat Completions payload missing 'choices[0]'");
  }
  const choice = raw.choices[0];
  if (!isPlainObject(choice.message)) {
    throw new Error("DeepSeek Chat Completions payload missing 'choices[0].message'");
  }
  const msg = choice.message;
  const providerRequestId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
  const actualModel = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null;

  const toolCalls: ParsedModelToolCall[] = [];
  if (msg.tool_calls !== undefined && msg.tool_calls !== null) {
    if (!Array.isArray(msg.tool_calls)) {
      throw new Error("DeepSeek assistant message 'tool_calls' must be an array");
    }
    for (const tc of msg.tool_calls) {
      if (!isPlainObject(tc) || !isPlainObject(tc.function)) {
        throw new Error("DeepSeek tool_call entry is malformed");
      }
      const callId = typeof tc.id === "string" ? tc.id.trim() : "";
      const name = typeof tc.function.name === "string" ? tc.function.name.trim() : "";
      if (!callId) {
        throw new Error("DeepSeek tool_call missing 'id'");
      }
      if (!name) {
        throw new Error("DeepSeek tool_call missing 'function.name'");
      }
      if (typeof tc.function.arguments !== "string") {
        throw new Error(`DeepSeek tool_call '${callId}' missing string 'function.arguments'`);
      }
      toolCalls.push({
        callId,
        name,
        rawArguments: tc.function.arguments,
        rawItem: tc,
      });
    }
  }

  const assistantText = typeof msg.content === "string" ? msg.content.trim() : "";
  if (toolCalls.length === 0 && !assistantText) {
    throw new Error("DeepSeek Chat Completions payload contained neither valid assistant text nor valid tool calls");
  }
  const usageObj = isPlainObject(raw.usage) ? raw.usage : null;
  const inputTokens = usageObj && typeof usageObj.prompt_tokens === "number" ? usageObj.prompt_tokens : null;
  const outputTokens = usageObj && typeof usageObj.completion_tokens === "number" ? usageObj.completion_tokens : null;

  return {
    providerRequestId,
    actualModel,
    actualEffort: null,
    toolCalls,
    assistantText,
    assistantTurnItem: msg,
    inputTokens,
    outputTokens,
  };
}
