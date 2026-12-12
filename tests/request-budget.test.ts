import assert from "node:assert/strict";
import { it } from "node:test";
import { POST as identify } from "../app/api/identify/route";
import { POST as chat } from "../app/api/chat/route";
import { TOOL_PROFILES } from "../lib/harness/policy";
import { RequestBudget } from "../lib/harness/request-budget";
import { clearINaturalistCache } from "../lib/inaturalist";
import { runAgentLoop } from "../lib/harness/runner";

it("charges elapsed time to the next stage, including the first model call", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const budget = new RequestBudget("identify", new AbortController().signal);
  await budget.run(async () => { now = budget.deadline - 1; });
  now++;
  let entered = false;
  await assert.rejects(budget.run(async () => { entered = true; }), { code: "RUN_BUDGET_EXCEEDED" });
  assert.equal(entered, false);
  const savedKey = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = "test-expired";
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
    await assert.rejects(runAgentLoop({
      profile: "identify", requestStartedAt: budget.startedAt,
      initialContents: [{ role: "user", parts: [{ text: "测试" }] }],
    }), { code: "RUN_BUDGET_EXCEEDED" });
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
  }
});

it("stops a pending body read on both endpoints and preserves client cancellation", async () => {
  for (const profile of ["identify", "chat"] as const) {
    const route = profile === "identify" ? identify : chat;
    const original = TOOL_PROFILES[profile].maxWallTimeMs;
    try {
      TOOL_PROFILES[profile].maxWallTimeMs = 30;
      const req = new Request("http://localhost/api/" + profile, { method: "POST" });
      req.json = () => new Promise(() => {});
      const response = await route(req);
      assert.equal(response.status, 504);
      assert.equal((await response.json()).code, "RUN_BUDGET_EXCEEDED");
    } finally {
      TOOL_PROFILES[profile].maxWallTimeMs = original;
    }
    const client = new AbortController();
    const budget = new RequestBudget(profile, client.signal);
    const pending = budget.run(() => new Promise(() => {}));
    client.abort();
    await assert.rejects(pending, { code: "REQUEST_ABORTED", httpStatus: 499 });
  }
});

for (const stream of [false, true]) {
  it("aborts stalled post-loop verification and returns one timeout via " + (stream ? "SSE" : "JSON"), async () => {
    const saved = { ...TOOL_PROFILES.identify };
    const original = globalThis.fetch;
    const { GEMINI_API_KEY, MOCK_MODE } = process.env;
    let lookupStarted = false, lookupStopped = false;
    try {
      clearINaturalistCache();
      process.env.MOCK_MODE = "false";
      process.env.GEMINI_API_KEY = "test-budget";
      TOOL_PROFILES.identify.maxWallTimeMs = 500;
      TOOL_PROFILES.identify.softWallTimeMs = 0;
      globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        const host = new URL(req.url).hostname;
        if (host === "api.inaturalist.org") {
          lookupStarted = true;
          return new Promise((_, reject) => {
            req.signal.addEventListener("abort", () => {
              lookupStopped = true;
              reject(req.signal.reason);
            }, { once: true });
          });
        }
        assert.equal(host, "generativelanguage.googleapis.com");
        const text = JSON.stringify({
          status: "identified", reply_markdown: "辨识报告", clarification_questions: [],
          identification: { category: "plant", common_name: "银杏", scientific_name: "Ginkgo biloba", confidence: 0.95 },
        });
        const answer = { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text }] } }] };
        return stream ? new Response("data: " + JSON.stringify(answer) + "\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }) : Response.json(answer);
      };
      const response = await identify(new Request("http://localhost/api/identify", {
        method: "POST", headers: { accept: stream ? "text/event-stream" : "application/json" },
        body: JSON.stringify({ images: [{ mimeType: "image/jpeg", data: "YWJjZA==" }] }),
      }));
      const body = await response.text();
      assert.equal(lookupStarted, true, body.slice(-500));
      assert.equal(lookupStopped, true);
      if (stream) {
        assert.equal(body.match(/"type":"error"/g)?.length, 1);
        assert.match(body, /"http_status":504/);
        assert.match(body, /"name":"guardrail.run_budget"/);
        for (const name of ["agent.identify", "tool.inaturalist_reconcile"]) {
          const line = body.split("\n").find(s => s.includes('"name":"' + name + '"'));
          assert.match(line ?? "", /"error_code":"RUN_BUDGET_EXCEEDED"/);
        }
        assert.doesNotMatch(body, /"type":"final_result"/);
      } else {
        assert.equal(response.status, 504);
        assert.equal(JSON.parse(body).code, "RUN_BUDGET_EXCEEDED");
      }
    } finally {
      Object.assign(TOOL_PROFILES.identify, saved);
      globalThis.fetch = original;
      clearINaturalistCache();
      if (MOCK_MODE === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = MOCK_MODE;
      if (GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = GEMINI_API_KEY;
    }
  });
}
