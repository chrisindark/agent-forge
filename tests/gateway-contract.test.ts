/**
 * Hermetic CLI tests for `scripts/gateway-contract.mjs`.
 *
 * The script talks to a loopback-only OpenAPI stub, so no live gateway is
 * involved. These assert the filtering (API-key/evaluation/cost only), the
 * schema summary, and the fail-closed exit codes that make the capture usable
 * from CI or a shell check.
 */
import { spawn } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${address.port}`;
}

function runContract(baseUrl: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["scripts/gateway-contract.mjs"], {
      env: { ...process.env, GATEWAY_URL: baseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("gateway-contract.mjs did not exit within 8s"));
    }, 8_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const spec = {
  info: { title: "Echo Gate", version: "2.0.0" },
  paths: {
    "/api/v1/admin/api-keys/": {
      post: {
        operationId: "createApiKey",
        requestBody: {
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ApiKeyCreate" } },
          },
        },
        responses: {
          "201": {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ApiKeyCreated" } },
            },
          },
          "409": { description: "conflict" },
        },
      },
    },
    "/api/v1/admin/api-keys/{key_id}": {
      delete: { operationId: "revokeApiKey", responses: { "204": { description: "revoked" } } },
    },
    "/api/v1/evaluations/": {
      post: {
        operationId: "queueEvaluation",
        requestBody: {
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/EvaluationCreate" } },
          },
        },
        responses: { "202": { description: "queued" } },
      },
    },
    "/api/v1/costs/estimate": {
      get: {
        operationId: "calculateCosts",
        responses: {
          "200": {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/CostEstimate" } },
            },
          },
        },
      },
    },
    "/api/v1/health/ready": { get: { operationId: "ready" } },
    "/api/v1/llm-usage/": { get: { operationId: "listUsage" } },
  },
  components: {
    schemas: {
      ApiKeyCreate: { type: "object", properties: { tenant: { type: "string" } } },
      ApiKeyCreated: { type: "object", properties: { key: { type: "string" } } },
      EvaluationCreate: { type: "object" },
      CostEstimate: { type: "object" },
      Unrelated: { type: "object" },
    },
  },
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe("gateway-contract CLI", () => {
  it("prints only API-key/evaluation/cost paths with their schema summary", async () => {
    const baseUrl = await listen((req, res) => {
      if (req.url !== "/openapi.json") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(spec));
    });

    const result = await runContract(baseUrl);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Echo Gate 2.0.0");
    expect(result.stdout).toContain("POST /api/v1/admin/api-keys/");
    expect(result.stdout).toContain("operationId: createApiKey");
    expect(result.stdout).toContain("body: ApiKeyCreate");
    expect(result.stdout).toContain("responses: 201:ApiKeyCreated, 409");
    expect(result.stdout).toContain("DELETE /api/v1/admin/api-keys/{key_id}");
    expect(result.stdout).toContain("POST /api/v1/evaluations/");
    expect(result.stdout).toContain("GET /api/v1/costs/estimate");
    expect(result.stdout).not.toContain("/api/v1/health/ready");
    expect(result.stdout).not.toContain("/api/v1/llm-usage/");
    expect(result.stdout).toContain("ApiKeyCreate:");
    expect(result.stdout).toContain("CostEstimate:");
    expect(result.stdout).not.toContain("Unrelated:");
    expect(result.stdout).toContain("docs/m5-mutating-tools.md");
  });

  it("reports an empty contract and still exits 0 when nothing matches", async () => {
    const baseUrl = await listen((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ paths: { "/api/v1/health/ready": { get: {} } } }));
    });

    const result = await runContract(baseUrl);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no API-key/evaluation/cost paths");
  });

  it("exits 1 when the schema endpoint returns an error", async () => {
    const baseUrl = await listen((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "unavailable" }));
    });

    const result = await runContract(baseUrl);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("returned HTTP 503");
  });

  it("exits 1 with a readable message when the gateway is unreachable", async () => {
    const result = await runContract(await closedPortUrl());

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not read");
    expect(result.stderr).toContain("Is the gateway running and GATEWAY_URL set?");
  });
});
