#!/usr/bin/env node
/**
 * Local, OpenAI-compatible stub gateway for live daemon smoke runs.
 *
 * Dev-only: never used by tests or CI. It answers every
 * `POST /api/v1/chat/completions` with one stub classification per thread found
 * in the user prompt, so the real daemon/CLI can be exercised against real
 * Gmail without spending real gateway tokens. Bind to loopback only.
 *
 *   node scripts/stub-gateway.mjs &
 *   GATEWAY_URL=http://127.0.0.1:8731 npm run daemon -- --once --dry-run --limit=2 --batch=2
 */
import http from "node:http";

const PORT = Number(process.env.STUB_GATEWAY_PORT ?? 8731);
const HOST = "127.0.0.1";

function classificationFor(threadId) {
  return {
    threadId,
    category: "notifications",
    importance: "low",
    urgency: "none",
    actionRequired: false,
    actionType: "none",
    sentiment: "neutral",
    suggestedAction: "keep",
    confidence: 0.9,
    reason: "Stub gateway classification for a live daemon smoke run.",
  };
}

const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    if (req.method !== "POST" || !req.url?.endsWith("/api/v1/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "stub gateway: only POST /api/v1/chat/completions" }));
      return;
    }

    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      // Fall through with an empty body; the stub still returns a valid answer.
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const userText = messages
      .filter((message) => message.role === "user")
      .map((message) => message.content ?? "")
      .join("\n");
    const threadIds = [...userText.matchAll(/Thread #\d+ \(id: "([^"]+)"\)/g)].map(
      (match) => match[1],
    );
    const classifications = (threadIds.length > 0 ? threadIds : ["stub-thread"]).map(
      classificationFor,
    );
    const content = `\`\`\`json\n${JSON.stringify(classifications)}\n\`\`\``;

    console.log(
      `[stub-gateway] ${req.method} ${req.url} → ${classifications.length} classification(s)`,
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "stub-chat-1",
        object: "chat.completion",
        model: body.model ?? "stub",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      }),
    );
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[stub-gateway] listening on http://${HOST}:${PORT}`);
});
