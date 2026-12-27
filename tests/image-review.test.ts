import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { createCommonsImageReviewer, type ReviewCandidate } from "../lib/harness/image-review";
import { TraceCollector } from "../lib/harness/trace";
import type { TokenUsage } from "../lib/schema";
import { imageBytes, json, modelResponse, PNG_BASE64, photoUrl, reviewAnswer, type ModelRequest } from "./helpers/commons-fixtures";

const original = { inlineData: { mimeType: "image/png", data: PNG_BASE64 } };
const target = { scientificName: "Canis familiaris", commonName: "法国斗牛犬", keyVisualFeatures: ["蝙蝠耳，短吻"], wikipedia: null };
const candidate = (id: string, url = photoUrl("French Bulldog", Number(id) || 1)): ReviewCandidate => ({ id, image: { url, source: "wikimedia_commons", title: "文件名不证明品种" } });
async function withModel<T>(run: (calls: ModelRequest[]) => Promise<T>, answer?: (request: ModelRequest) => unknown) {
  const savedFetch = globalThis.fetch, savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-review";
  const calls: ModelRequest[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init); assert.equal(new URL(req.url).hostname, "generativelanguage.googleapis.com");
    const body = await req.json() as ModelRequest; calls.push(body);
    return json(modelResponse([{ text: JSON.stringify(answer ? answer(body) : reviewAnswer(body)) }]));
  };
  try { return await run(calls); }
  finally { globalThis.fetch = savedFetch; if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey; }
}
describe("Commons actual visual review", () => {
  it("sends original images and actual candidate bytes with labels, target and visual basis", async () => {
    await withModel(async calls => {
      let usage: TokenUsage | undefined;
      const collector = new TraceCollector({ name: "review" });
      const reviewer = createCommonsImageReviewer({ originalParts: [original, original], modelId: "gemini-3.1-flash-lite", collector,
        fetchImpl: async () => imageBytes(), onUsage: value => { usage = value; } });
      const result = await reviewer(target, [candidate("1"), candidate("2", photoUrl("French Bulldog", 2).replace("upload.wikimedia.org", "thumb.wikimedia.org"))], new AbortController().signal, 1);
      assert.equal(result.decisions.length, 2); assert.equal(calls.length, 1);
      const parts = calls[0].contents.flatMap(content => content.parts);
      assert.equal(parts.filter(part => part.inlineData?.data === PNG_BASE64).length, 4);
      assert.match(JSON.stringify(parts.filter(part => part.text)), /法国斗牛犬/);
      assert.match(JSON.stringify(parts.filter(part => part.text)), /蝙蝠耳/);
      assert.equal(usage?.total_tokens, 120);
      const span = collector.getSpans().find(span => span.name === "llm.commons_image_review");
      assert.ok(span?.output && JSON.stringify(span.output).includes("suitable"));
      assert.match(calls[0].systemInstruction!.parts[0].text!, /不能只靠文件名/);
      assert.match(calls[0].systemInstruction!.parts[0].text!, /只影响排序/);
      assert.match(calls[0].systemInstruction!.parts[0].text!, /难以排除近似种/);
    });
  });
  it("keeps a valid decision when another entry is malformed, without trusting duplicate IDs", async () => {
    await withModel(async () => {
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite", fetchImpl: async () => imageBytes() });
      const result = await reviewer(target, [candidate("1"), candidate("2"), candidate("3")], new AbortController().signal, 1);
      assert.deepEqual(result.decisions.map(item => item.id), ["1"]);
      assert.deepEqual(result.retryQueries, ["French Bulldog"]);
    }, () => ({ decisions: [
      { id: "1", verdict: "suitable", reason: "形态吻合" }, { id: "2", verdict: "suitable" },
      { id: "3", verdict: "suitable", reason: "形态吻合" }, { id: "3" }, null,
    ], retry_queries: [null, "French Bulldog", "https://example.com/"] }));
  });
  it("tries only the same original file and embeds a bounded preview only for accepted photos", async () => {
    await withModel(async calls => {
      const originalUrl = photoUrl("French Bulldog", 1);
      const thumb = originalUrl.replace("/commons/", "/commons/thumb/") + "/960px-French_Bulldog_1.jpg";
      const first = candidate("1", thumb), second = candidate("2", thumb);
      first.image.original_url = originalUrl;
      second.image.original_url = photoUrl("Other subject", 2);
      const requests: string[] = [];
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite",
        fetchImpl: async input => {
          requests.push(String(input));
          if (String(input) === thumb) return new Response(null, { status: 404 });
          return new Response(readFileSync("public/demo/monstera-1.jpg"), { headers: { "Content-Type": "image/jpeg" } });
        } });
      const result = await reviewer(target, [first, second, candidate("3")], new AbortController().signal, 1);
      assert.equal(requests.filter(url => url === originalUrl).length, 1);
      assert.ok(!requests.includes(second.image.original_url));
      assert.equal(calls[0].contents[0].parts.filter(part => part.inlineData).length, 3);
      assert.deepEqual([...result.previews!.keys()], ["1"]);
      const preview = result.previews!.get("1")!;
      assert.match(preview, /^data:image\/webp;base64,/);
      assert.ok(preview.length <= 66_000);
    }, () => ({ decisions: [
      { id: "1", verdict: "suitable", reason: "匹配" }, { id: "3", verdict: "uncertain", reason: "证据不足" },
    ] }));
  });
  it("only accepts IDs whose bytes were loaded and rejects repeated IDs", async () => {
    await withModel(async () => {
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite", fetchImpl: async () => imageBytes() });
      const result = await reviewer(target, [candidate("1"), candidate("2")], new AbortController().signal, 1);
      assert.deepEqual(result.decisions, [{ id: "2", verdict: "uncertain", reason: "无法确认品种" }]);
    }, () => ({ decisions: [
      { id: "1", verdict: "suitable", reason: "重复" }, { id: "1", verdict: "suitable", reason: "重复" },
      { id: "2", verdict: "uncertain", reason: "无法确认品种" }, { id: "not-provided", verdict: "suitable", reason: "幻觉" },
    ] }));
  });
  it("isolates unloadable photos and never lets their filenames stand in for visual input", async () => {
    await withModel(async calls => {
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite", fetchImpl: async input =>
        String(input).includes("_1.jpg") ? new Response("not an image", { headers: { "Content-Type": "text/html" } }) : imageBytes() });
      const result = await reviewer(target, [candidate("1"), candidate("2")], new AbortController().signal, 1);
      assert.equal(calls.length, 1); assert.deepEqual(result.decisions.map(decision => decision.id), ["2"]);
      assert.equal(calls[0].contents[0].parts.filter(part => part.inlineData).length, 2);
    });
  });
  it("rejects non-Commons hosts, unsupported MIME, invalid signatures and oversized files", async () => {
    await withModel(async calls => {
      let fetched = 0;
      const fetcher: typeof fetch = async input => {
        fetched++;
        const n = new URL(String(input)).pathname.match(/_(\d)\.jpg/)?.[1];
        if (n === "2") return new Response("text", { headers: { "Content-Type": "image/jpeg" } });
        if (n === "3") return new Response("bytes", { headers: { "Content-Type": "image/png", "Content-Length": String(4 * 1024 * 1024) } });
        if (n === "4") return new Response(new Uint8Array(3 * 1024 * 1024 + 1), { headers: { "Content-Type": "image/png" } });
        return new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
      };
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite", fetchImpl: fetcher });
      const result = await reviewer(target, [candidate("1", "https://example.com/private.jpg"), candidate("2"), candidate("3"), candidate("4"), candidate("5")], new AbortController().signal, 1);
      assert.deepEqual(result.decisions, []); assert.equal(fetched, 4); assert.equal(calls.length, 0);
    });
  });
  it("does no review without user originals, after cancellation or when the token budget is closed", async () => {
    await withModel(async calls => {
      for (const mode of ["no-original", "aborted", "budget"]) {
        const controller = new AbortController(); if (mode === "aborted") controller.abort();
        const reviewer = createCommonsImageReviewer({ originalParts: mode === "no-original" ? [] : [original], modelId: "gemini-3.1-flash-lite",
          canStart: () => mode !== "budget", fetchImpl: async () => { assert.fail("must not load photos"); } });
        assert.deepEqual((await reviewer(target, [candidate("1")], controller.signal, 1)).decisions, []);
      }
      assert.equal(calls.length, 0);
    });
  });
  it("accounts for a malformed model response and fails closed without touching prose", async () => {
    await withModel(async calls => {
      const usages: TokenUsage[] = [], collector = new TraceCollector({ name: "review" });
      const reviewer = createCommonsImageReviewer({ originalParts: [original], modelId: "gemini-3.1-flash-lite", collector,
        fetchImpl: async () => imageBytes(), onUsage: usage => usages.push(usage) });
      await assert.rejects(reviewer(target, [candidate("1")], new AbortController().signal, 1));
      assert.equal(calls.length, 1); assert.equal(usages[0].total_tokens, 120);
      assert.equal(collector.getSpans().find(span => span.name === "llm.commons_image_review")?.status, "error");
    }, () => ({ decisions: "invalid" }));
  });
});
