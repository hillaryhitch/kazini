/**
 * A scripted stand-in for a model service, used only to drive the REAL Freehand binary in the smoke test without a real
 * model. Speaks the Anthropic Messages API (POST /v1/messages, streamed) and OpenAI Chat Completions (POST /v1/chat/completions,
 * streamed). Each request pops the next step of the script: {tool:"bash", input:{...}}, {mcp:"name", input:{...}} (any tool name),
 * {text:"..."}, {status:429, body:{...}} for an error. It records every request body so tests can inspect what the harness sent.
 * NOT a model: no reasoning, no judgement.
 */
import { createServer } from "node:http";

export function startMockModel(script, { onRequest } = {}) {
  const requests = [];
  let n = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { /* ignore */ }
      const url = (req.url || "").split("?")[0];
      requests.push({ url, method: req.method, headers: req.headers, body });
      onRequest?.(requests[requests.length - 1]);
      const anthropic = url.endsWith("/v1/messages");
      const chat = url.endsWith("/chat/completions");
      if (!anthropic && !chat) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "not found", type: "not_found" } })); return; }
      const step = script[Math.min(n++, script.length - 1)] ?? { text: "done" };
      if (step.status) { res.writeHead(step.status, { "content-type": "application/json" }); res.end(JSON.stringify(step.body ?? { error: { message: "error", type: "api_error" } })); return; }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const ev = (name, data) => res.write(anthropic ? `event: ${name}\ndata: ${JSON.stringify(data)}\n\n` : `data: ${JSON.stringify(data)}\n\n`);
      const usage = { input_tokens: 100 + n * 10, output_tokens: 20 };
      const tool = step.tool ?? step.mcp;
      if (anthropic) {
        ev("message_start", { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model ?? "mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usage.input_tokens, output_tokens: 1 } } });
        if (tool) {
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: tool, input: {} } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input ?? {}) } });
        } else {
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.text ?? "done" } });
        }
        ev("content_block_stop", { type: "content_block_stop", index: 0 });
        ev("message_delta", { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
        ev("message_stop", { type: "message_stop" });
      } else {
        const base = { id: `chatcmpl-${n}`, object: "chat.completion.chunk", created: 1, model: body.model ?? "mock" };
        if (tool) ev("c", { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: tool, arguments: JSON.stringify(step.input ?? {}) } }] }, finish_reason: null }] });
        else ev("c", { ...base, choices: [{ index: 0, delta: { role: "assistant", content: step.text ?? "done" }, finish_reason: null }] });
        ev("c", { ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens } });
        res.write("data: [DONE]\n\n");
      }
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, requests, server, stop: () => new Promise((r) => server.close(() => r())),
  })));
}
