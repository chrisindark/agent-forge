/**
 * Binds gateway tools for Echo Ops (grows at M2 — see SPEC §9 catalog).
 */
import type { GatewayClient } from "../../core/gateway/gateway-client.js";
import type { AnyToolDef } from "../../core/types.js";
import { createGatewayHealthTool } from "../../tools/gateway/health.js";
import {
  createListTracesTool,
  createGetTraceTool,
  createGetTraceByHashTool,
} from "../../tools/gateway/traces.js";
import {
  createCacheDashboardTool,
  createLatencyReportTool,
  createListUsageTool,
} from "../../tools/gateway/analytics.js";
import {
  createRecallDiagnosticsTool,
  createRerankCheckTool,
} from "../../tools/gateway/retrieval.js";

export function createEchoOpsTools(client: GatewayClient): AnyToolDef[] {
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
