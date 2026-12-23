/**
 * OpenAI-compatible chat client.
 *
 * Provider-agnostic shape; provider-specific body fields (e.g. `service_name`,
 * `session_id`) are passed in as `extraBody`/options by the wiring layer.
 * Never streams — expects one JSON completion response.
 */
import { randomUUID } from "node:crypto";
import { GatewayError, parseRetryAfterMs } from "./errors.js";
import { redactText } from "./redact.js";
import type { Message, OpenAIToolDef, TokenUsage } from "./types.js";
import { emptyUsage } from "./types.js";

export type LlmAuthType = "x-api-key" | "bearer" | "none";

export interface LlmClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** Chat completions path (default `/v1/chat/completions`). */
  chatCompletionsPath?: string;
  /**
   * Auth header strategy:
   * - x-api-key: `X-API-Key: <key>` (default)
   * - bearer: `Authorization: Bearer <key>` (standard OpenAI-compatible)
   * - none: no auth header (local endpoints)
   */
  authType?: LlmAuthType;
  /** Extra body fields merged into chat request (e.g. `service_name` for gateways that require it). */
  extraBody?: Record<string, unknown>;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Per-call timeout. */
  timeoutMs?: number;
}

export type ToolChoice = "auto" | "required" | "none";

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: OpenAIToolDef[];
  toolChoice?: ToolChoice;
  temperature?: number;
  maxTokens?: number;
  /** Optional session/cache scope key (provider-specific). */
  sessionId?: string;
}

export interface ChatResponse {
  /** Assistant message: `content` and/or `tool_calls`, exactly as sent back. */
  message: Message;
  finishReason: string | null;
  usage: TokenUsage;
  /** Effective model served (provider-side routing/fallback may switch it). */
  model: string;
  requestedModel: string;
  /** Provider/gateway metadata when present. */
  cacheInfo?: unknown;
  /** Raw X-Cache response header when present. */
  xCache: string | null;
  /** X-Request-ID sent with the call. */
  requestId: string;
  latencyMs: number;
}

/** What the agent loop needs — lets tests fake the model. */
export interface LlmLike {
  chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse>;
}

interface WireMessage {
  role: string;
  content: string | null;
  tool_calls?:
    | {
        id: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }[]
    | null;
  tool_call_id?: string | null;
}

interface WireResponse {
  model?: string;
  choices?: {
    message?: WireMessage;
    finish_reason?: string | null;
  }[];
  usage?: Partial<TokenUsage> | null;
  cache_info?: unknown;
}

export class LlmClient implements LlmLike {
  private readonly baseUrl: string;
  private readonly extraBody: Record<string, unknown>;
  private readonly defaultTimeoutMs: number;
  private readonly chatCompletionsPath: string;
  private readonly authType: LlmAuthType;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: LlmClientOptions) {
    this.authType = opts.authType ?? "x-api-key";
    this.apiKey = opts.apiKey ?? "";
    this.chatCompletionsPath = normalizePath(opts.chatCompletionsPath ?? "/v1/chat/completions");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.extraBody = opts.extraBody ?? {};
    this.defaultTimeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async chat(req: ChatRequest, signal?: AbortSignal): Promise<ChatResponse> {
    const requestId = `af-${randomUUID()}`;
    const startedAt = Date.now();

    const body = {
      ...this.extraBody,
      model: req.model,
      messages: req.messages,
      temperature: req.temperature,
      max_tokens: req.maxTokens,
      ...(req.tools && req.tools.length > 0
        ? { tools: req.tools, tool_choice: req.toolChoice ?? "auto" }
        : {}),
      ...(req.sessionId ? { session_id: req.sessionId } : {}),
    };

    const res = await this.requestDetailed<WireResponse>(
      this.chatCompletionsPath,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-ID": requestId,
        },
        body: JSON.stringify(body),
      },
      signal,
    );

    const latencyMs = Date.now() - startedAt;
    const parsed = res.data;
    const choice = parsed.choices?.[0];
    if (!choice?.message) {
      throw new GatewayError({
        message: "LLM response contained no choices[0].message",
        status: 200,
        kind: "unknown",
        detail: parsed,
      });
    }

    const message = normalizeMessage(choice.message);
    return {
      message,
      finishReason: choice.finish_reason ?? null,
      usage: normalizeUsage(parsed.usage),
      model: parsed.model ?? req.model, // effective model (provider routing/fallback may switch it)
      requestedModel: req.model,
      cacheInfo: parsed.cache_info,
      xCache: res.headers.get("x-cache"),
      requestId,
      latencyMs,
    };
  }

  private async requestDetailed<T>(
    path: string,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<{ data: T; headers: Headers }> {
    if (signal?.aborted) {
      throw new GatewayError({
        message: `LLM request aborted: ${path}`,
        status: 0,
        kind: "network",
      });
    }
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.defaultTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();

    const headers: Record<string, string> = {};
    if (this.authType !== "none" && this.apiKey) {
      if (this.authType === "bearer") headers["Authorization"] = `Bearer ${this.apiKey}`;
      else headers["X-API-Key"] = this.apiKey;
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...headers,
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw new GatewayError({
          message: signal?.aborted
            ? `LLM request aborted: ${path}`
            : `LLM request timed out after ${this.defaultTimeoutMs}ms: ${path}`,
          status: 0,
          kind: "network",
          cause: err,
        });
      }
      const cause = (err as { cause?: { code?: unknown; hostname?: unknown; port?: unknown } })
        ?.cause;
      const detailParts: string[] = [];
      if (typeof cause?.code === "string") detailParts.push(cause.code);
      if (typeof cause?.hostname === "string") detailParts.push(cause.hostname);
      if (typeof cause?.port === "number") detailParts.push(`port ${cause.port}`);
      const detail = detailParts.length > 0 ? ` (${detailParts.join(" ")})` : "";
      throw new GatewayError({
        message: redactText(
          `LLM endpoint unreachable at ${this.baseUrl}: ${(err as Error).message}${detail}`,
        ),
        status: 0,
        kind: "network",
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (!res.ok) {
      const detail = await safeText(res);
      throw new GatewayError({
        message: `LLM ${init.method ?? "GET"} ${path} returned ${res.status}`,
        status: res.status,
        retryAfterMs: parseRetryAfterMs(res.headers.get("Retry-After")),
        detail,
      });
    }

    if (res.status === 204) return { data: undefined as T, headers: res.headers };
    return { data: (await res.json()) as T, headers: res.headers };
  }
}

/** Map the wire message onto our `Message`, dropping provider-only fields. */
function normalizeMessage(wire: WireMessage): Message {
  const toolCalls = (wire.tool_calls ?? [])
    .filter((tc) => tc && typeof tc.id === "string")
    .map((tc) => ({
      id: tc.id as string,
      type: "function" as const,
      function: {
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "{}",
      },
    }));

  const message: Message = {
    role: (wire.role as Message["role"]) ?? "assistant",
    content: wire.content ?? null,
  };
  // Preserve tool_calls — required when the assistant message is echoed back.
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (wire.tool_call_id) message.tool_call_id = wire.tool_call_id;
  return message;
}

function normalizeUsage(usage: Partial<TokenUsage> | null | undefined): TokenUsage {
  if (!usage) return emptyUsage();
  return {
    prompt_tokens: usage.prompt_tokens ?? 0,
    completion_tokens: usage.completion_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
  };
}

async function safeText(res: Response): Promise<string | undefined> {
  try {
    const text = await res.text();
    return redactText(text).slice(0, 2000);
  } catch {
    return undefined;
  }
}

function normalizePath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}
