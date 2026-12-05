import { test } from "node:test";
import assert from "node:assert/strict";
import { askJson, createClient } from "../src/llm.js";

// Regression (Task 14 live run): the SDK's bundled node-fetch 2 failed every call on Node 22 with
// "Premature close". The client must go through the platform fetch, looked up at call time.
test("askJson calls the Messages API through globalThis.fetch and parses the JSON reply", async () => {
  const real = globalThis.fetch;
  const calls: { url: string; body: { model: string; system: string } }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const msg = {
      id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: 'Here you go: {"verdict":"ok","n":3}' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    return new Response(JSON.stringify(msg), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const out = await askJson<{ verdict: string; n: number }>("sys", "user", 50, createClient("test-key"));
    assert.deepEqual(out, { verdict: "ok", n: 3 });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/v1\/messages$/);
    assert.equal(calls[0]!.body.system, "sys");
  } finally {
    globalThis.fetch = real;
  }
});
