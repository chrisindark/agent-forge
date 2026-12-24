/**
 * Adapter turning MCP tools (from `McpClientLike` / `chain-mcp`) into typed
 * Agent Forge `ToolDef` entries with fail-closed mutation classification.
 */
import { z } from "zod";
import { redactText } from "../../core/redact.js";
import type { ToolRegistry } from "../../core/tools/registry.js";
import type { AnyToolDef, JSONSchema, ToolDef } from "../../core/types.js";
import {
  McpClientError,
  type McpClientLike,
  type McpToolAdapterOptions,
  type McpToolClassification,
  type McpToolInfo,
  type McpToolResult,
} from "./types.js";

const MAX_TOOL_NAME_LEN = 64;

/**
 * Fetch tools from an MCP client and adapt them into Agent Forge `ToolDef`s.
 *
 * Security invariant: every adapted tool defaults to `mutating: true`
 * (fail-closed) so it cannot execute without a `ToolApprovalHandler` and
 * `mutationBudget` unless explicitly classified read-only.
 */
export async function loadMcpTools(
  client: McpClientLike,
  options: McpToolAdapterOptions = {},
  signal?: AbortSignal,
): Promise<AnyToolDef[]> {
  const remoteTools = await client.listTools(signal);
  const allowSet = options.allowTools ? new Set(options.allowTools) : undefined;
  const denySet = new Set(options.denyTools ?? []);
  const readOnlySet = new Set(options.readOnlyTools ?? []);
  const mutatingSet = new Set(options.mutatingTools ?? []);
  const trustAnnotations = options.trustServerAnnotations === true;

  const adapted: AnyToolDef[] = [];
  const usedNames = new Map<string, string>();

  for (const tool of remoteTools) {
    if (typeof tool?.name !== "string" || tool.name.trim().length === 0) {
      throw new McpClientError({
        kind: "protocol",
        message: "MCP tool entry is missing a non-empty string name",
      });
    }
    if (denySet.has(tool.name)) continue;
    if (allowSet && !allowSet.has(tool.name)) continue;

    const classification = classifyMcpTool(
      tool,
      mutatingSet,
      readOnlySet,
      trustAnnotations,
      options.classifyTool,
    );
    if (classification === "deny") continue;

    const localName = normalizeToolName(tool.name, options.prefix);
    const existing = usedNames.get(localName);
    if (existing !== undefined) {
      throw new Error(
        `MCP tool name collision: "${existing}" and "${tool.name}" both map to "${localName}"`,
      );
    }
    usedNames.set(localName, tool.name);

    adapted.push(
      createMcpToolDef(client, tool, localName, classification === "mutating", options.timeoutMs),
    );
  }

  return adapted;
}

/** Discover MCP tools and register them into an Agent Forge `ToolRegistry`. */
export async function registerMcpTools(
  registry: ToolRegistry,
  client: McpClientLike,
  options: McpToolAdapterOptions = {},
  signal?: AbortSignal,
): Promise<AnyToolDef[]> {
  const tools = await loadMcpTools(client, options, signal);
  // Preflight against existing registry entries so registration is atomic.
  for (const tool of tools) {
    if (registry.get(tool.name)) {
      throw new Error(`MCP tool registration collision: "${tool.name}" is already registered`);
    }
  }
  for (const tool of tools) {
    registry.register(tool);
  }
  return tools;
}

function classifyMcpTool(
  tool: McpToolInfo,
  mutatingSet: ReadonlySet<string>,
  readOnlySet: ReadonlySet<string>,
  trustServerAnnotations: boolean,
  classifier?: (tool: McpToolInfo) => McpToolClassification | undefined,
): McpToolClassification {
  if (mutatingSet.has(tool.name)) return "mutating";

  if (classifier) {
    const decided = classifier(tool);
    if (decided !== undefined) return decided;
  }

  if (readOnlySet.has(tool.name)) return "read_only";

  if (
    trustServerAnnotations &&
    tool.annotations?.readOnlyHint === true &&
    tool.annotations?.destructiveHint !== true
  ) {
    return "read_only";
  }

  // Fail closed: unknown tools are treated as mutating until allowlisted.
  return "mutating";
}

function createMcpToolDef(
  client: McpClientLike,
  tool: McpToolInfo,
  localName: string,
  mutating: boolean,
  timeoutMs?: number,
): ToolDef<Record<string, unknown>> {
  const parameters = normalizeInputSchema(tool.inputSchema);
  const requiredKeys = Array.isArray(parameters["required"])
    ? parameters["required"].filter((k): k is string => typeof k === "string")
    : [];

  const schema = buildArgsSchema(requiredKeys);
  const description =
    (typeof tool.description === "string" ? tool.description.trim() : "") ||
    `MCP tool ${tool.name}`;

  const def: ToolDef<Record<string, unknown>> = {
    name: localName,
    description,
    schema,
    parameters,
    mutating,
    handler: async (args, ctx) => {
      const result = await client.callTool(tool.name, args, ctx.signal);
      if (result.isError) {
        throw new Error(redactText(extractErrorMessage(tool.name, result)));
      }
      return unwrapToolResult(result);
    },
  };

  if (timeoutMs !== undefined) {
    def.timeoutMs = timeoutMs;
  }
  return def;
}

function buildArgsSchema(requiredKeys: readonly string[]): z.ZodType<Record<string, unknown>> {
  const base = z.record(z.string(), z.unknown());
  if (requiredKeys.length === 0) return base;

  return base.superRefine((obj, ctx) => {
    for (const key of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `Required property "${key}" is missing`,
        });
      }
    }
  });
}

function normalizeInputSchema(raw?: Record<string, unknown>): JSONSchema {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const schemaType = raw["type"];
  const describesObject =
    schemaType === undefined ||
    schemaType === "object" ||
    (Array.isArray(schemaType) && schemaType.includes("object"));
  if (!describesObject) {
    throw new McpClientError({
      kind: "protocol",
      message: `MCP tool inputSchema must describe an object (got type ${JSON.stringify(schemaType)})`,
    });
  }
  const out: JSONSchema = { ...raw };
  if (out["type"] === undefined) out["type"] = "object";
  return out;
}

function unwrapToolResult(result: McpToolResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const content = Array.isArray(result.content) ? result.content : [];
  if (content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") {
    const text = content[0].text;
    const trimmed = text.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        // Fall through to plain text.
      }
    }
    return text;
  }
  return { content };
}

function extractErrorMessage(toolName: string, result: McpToolResult): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => (b.text as string).trim())
    .filter(Boolean)
    .join(" ");
  return text ? `MCP tool "${toolName}" failed: ${text}` : `MCP tool "${toolName}" returned error`;
}

/**
 * Normalize an MCP tool name (with optional prefix) to match Agent Forge's
 * `/^[a-zA-Z0-9_-]{1,64}$/` rule. Appends a deterministic FNV-1a hash suffix
 * when truncation is required so distinct long names remain distinct.
 */
export function normalizeToolName(remoteName: string, prefix = ""): string {
  const raw = `${prefix}${remoteName}`;
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  const base = cleaned || "mcp_tool";
  if (base.length <= MAX_TOOL_NAME_LEN) {
    return base;
  }

  const hash = fnv1aHex(raw);
  const keep = MAX_TOOL_NAME_LEN - hash.length - 1; // "-" + 8 hex chars
  return `${base.slice(0, keep).replace(/[_-]+$/, "")}-${hash}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
