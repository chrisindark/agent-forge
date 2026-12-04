/**
 * Gateway diagnostics catalog — read-only tools over the configured gateway's
 * observability API.
 *
 * Binds the nine diagnostic tools to a `GatewayClient`. Wrap the result in an
 * agent of your own (prompt + tool list); the catalog itself carries no persona.
 *
 * Initially built against Echo Gate's observability endpoints as the first
 * target; the tools call whatever gateway the client is pointed at.
 */
import type { GatewayClient } from "../../core/gateway/gateway-client.js";
import type { AnyToolDef } from "../../core/types.js";
import { createGatewayHealthTool } from "./health.js";
import { createListTracesTool, createGetTraceTool, createGetTraceByHashTool } from "./traces.js";
import {
  createCacheDashboardTool,
  createLatencyReportTool,
  createListUsageTool,
} from "./analytics.js";
import { createRecallDiagnosticsTool, createRerankCheckTool } from "./retrieval.js";

export function createGatewayDiagnosticTools(client: GatewayClient): AnyToolDef[] {
  return [
    createGatewayHealthTool(client),
    createListTracesTool(client),
    createGetTraceTool(client),
    createGetTraceByHashTool(client),
    createCacheDashboardTool(client),
    createLatencyReportTool(client),
    createListUsageTool(client),
    createRecallDiagnosticsTool(client),
    createRerankCheckTool(client),
  ];
}
