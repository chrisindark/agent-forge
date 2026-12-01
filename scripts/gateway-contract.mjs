#!/usr/bin/env node
/**
 * Prints the Echo Gate v2 routes and schemas that the M5 mutating tools need.
 *
 * Reads `GATEWAY_URL` from the environment/.env, fetches `/openapi.json`, and
 * prints only the paths related to API keys, evaluations, and costs. The output
 * is what goes into the contract table in `docs/m5-mutating-tools.md`; this
 * script never sends credentials and never calls anything mutating.
 *
 *   npm run contract:gateway
 */
import "dotenv/config";

const baseUrl = (process.env.GATEWAY_URL ?? "http://localhost:8000").replace(/\/+$/, "");
const matcher = /api[-_]?keys?|evaluat|cost/i;
const timeoutMs = 10_000;

function fail(message) {
  console.error(`[contract] ${message}`);
  process.exitCode = 1;
}

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeoutMs);

try {
  const res = await fetch(`${baseUrl}/openapi.json`, { signal: controller.signal });
  if (!res.ok) {
    fail(`${baseUrl}/openapi.json returned HTTP ${res.status}`);
  } else {
    const spec = await res.json();
    const paths = Object.entries(spec.paths ?? {}).filter(([path]) => matcher.test(path));

    console.log(
      `[contract] ${baseUrl} — ${spec.info?.title ?? "gateway"} ${spec.info?.version ?? ""}`,
    );
    if (paths.length === 0) {
      console.log("[contract] no API-key/evaluation/cost paths in this schema.");
    }

    for (const [path, operations] of paths) {
      for (const [method, operation] of Object.entries(operations ?? {})) {
        const requestRef = operation?.requestBody?.content?.["application/json"]?.schema?.$ref;
        const responses = Object.entries(operation?.responses ?? {})
          .map(([status, response]) => {
            const ref = response?.content?.["application/json"]?.schema?.$ref;
            return ref ? `${status}:${ref.split("/").pop()}` : status;
          })
          .join(", ");
        console.log(`\n${method.toUpperCase()} ${path}`);
        if (operation?.operationId) console.log(`  operationId: ${operation.operationId}`);
        if (requestRef) console.log(`  body: ${requestRef.split("/").pop()}`);
        if (responses) console.log(`  responses: ${responses}`);
      }
    }

    const schemas = spec.components?.schemas ?? {};
    const wanted = Object.keys(schemas).filter((name) => matcher.test(name));
    if (wanted.length > 0) {
      console.log("\n[contract] component schemas:");
      for (const name of wanted) {
        console.log(`  ${name}: ${JSON.stringify(schemas[name])}`);
      }
    }
    console.log("\n[contract] record these in docs/m5-mutating-tools.md §3.");
  }
} catch (err) {
  const reason = err instanceof Error ? err.message : String(err);
  fail(
    `could not read ${baseUrl}/openapi.json (${reason}). Is the gateway running and GATEWAY_URL set?`,
  );
} finally {
  clearTimeout(timer);
}
