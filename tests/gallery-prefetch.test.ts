import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Content, Part } from "@google/genai";
import { POST } from "../app/api/identify/route";
import { clearINaturalistCache } from "../lib/inaturalist";
import { AgentIdentifyResponseSchema, type ReferenceImage } from "../lib/schema";
import { clearWikipediaCache } from "../lib/wikipedia";
import { clearCommonsCache } from "../lib/wikimedia-commons";
import type { ReferenceGalleryInput } from "../lib/reference-gallery";
import { ReferenceGalleryPrefetch } from "../lib/harness/gallery-prefetch";
import type { ImageReviewer } from "../lib/harness/image-review";
import { TraceCollector } from "../lib/harness/trace";
import { runAgentLoop } from "../lib/harness/runner";
import type { AgentStreamEvent } from "../lib/harness/events";
import { commonsBody, deferred, imageBytes, isReview, json, modelResponse, PNG_BASE64, photoUrl, reviewAnswer, type ModelRequest } from "./helpers/commons-fixtures";

const SCI = "Panthera uncia", SCI2 = "Panthera onca";
const common = (sci: string) => sci === SCI ? "雪豹" : "美洲豹";
const native = (name: string, args: Record<string, unknown>): Part => ({ functionCall: { name, args } });
const skill = native("read_skill", { skill_id: "animal", reason: "读取动物规范。" });
const checks = (sci = SCI) => [native("verify_inaturalist", { query: sci, common_name: common(sci), reference_query_en: sci,
  key_visual_features: ["灰白毛皮，粗长尾"], category_hint: "animal", reason: "核验候选。" })];
const report = (sci = SCI): Part[] => [{ text: JSON.stringify({ status: "identified", reply_markdown: "BODY_ONCE", clarification_questions: [],
  identification: { category: "animal", common_name: common(sci), scientific_name: sci, confidence: 0.95 } }) }];
const initialContents: Content[] = [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: PNG_BASE64 } }, { text: "识别照片。" }] }];

async function transport<T>(replies: Part[][], run: (state: { main: ModelRequest[]; reviews: ModelRequest[]; queries: string[] }) => Promise<T>, hooks: {
  model?: (index: number, request: ModelRequest) => Promise<void>;
  inat?: () => Promise<void>; wiki?: () => Promise<void>;
  commons?: (query: string, signal: AbortSignal) => Promise<Response>;
  review?: (request: ModelRequest, index: number) => Promise<unknown>;
} = {}) {
  const saved = { fetch: globalThis.fetch, key: process.env.GEMINI_API_KEY, mock: process.env.MOCK_MODE };
  process.env.GEMINI_API_KEY = "test-gallery-parallel"; process.env.MOCK_MODE = "false";
  clearINaturalistCache(); clearWikipediaCache(); clearCommonsCache();
  const state = { main: [] as ModelRequest[], reviews: [] as ModelRequest[], queries: [] as string[] };
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url);
    if (url.hostname === "generativelanguage.googleapis.com") {
      const body = await req.json() as ModelRequest;
      if (isReview(body)) {
        state.reviews.push(body);
        return json(modelResponse([{ text: JSON.stringify(await hooks.review?.(body, state.reviews.length) ?? reviewAnswer(body)) }]));
      }
      state.main.push(body);
      const index = state.main.length;
      await hooks.model?.(index, body);
      assert.ok(replies[index - 1], "Unexpected extra prose model turn");
      if (url.pathname.includes("streamGenerateContent")) {
        const parts = replies[index - 1].flatMap(part => part.text ? (part.text.match(/[\s\S]{1,24}/g) ?? []).map(text => ({ text })) : [part]);
        return new Response(parts.map(part => `data: ${JSON.stringify(modelResponse([part]))}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      return json(modelResponse(replies[index - 1]));
    }
    if (url.hostname === "api.inaturalist.org") {
      await hooks.inat?.();
      const sci = url.searchParams.get("q") || SCI;
      return json({ results: [{ id: sci === SCI ? 74831 : 74832, name: sci, rank: "species", preferred_common_name: common(sci),
        ancestors: [{ rank: "kingdom", name: "Animalia" }], conservation_status: { status: "VU" }, conservation_statuses: [],
        wikipedia_url: "https://zh.wikipedia.org/wiki/Example", wikipedia_summary: "INAT_REFERENCE：一般生境介绍，仅供参考。",
        default_photo: { medium_url: "https://example.com/forbidden-inat.jpg" },
      }] });
    }
    if (url.hostname === "commons.wikimedia.org") {
      const query = (url.searchParams.get("gsrsearch") || "").match(/^"([^"]+)"/)?.[1] || "";
      state.queries.push(query);
      return hooks.commons ? hooks.commons(query, req.signal) : json(commonsBody(query));
    }
    if (["en.wikipedia.org", "zh.wikipedia.org"].includes(url.hostname)) {
      await hooks.wiki?.();
      return json({ title: "雪豹", extract: "WIKI_REFERENCE：物种的一般介绍，仅供参考。", thumbnail: { source: "https://example.com/forbidden-wiki.jpg" },
        content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/雪豹" } } });
    }
    if (url.hostname === "upload.wikimedia.org") return imageBytes();
    throw new Error(`Unexpected URL: ${url.origin}${url.pathname}`);
  };
  try { return await run(state); }
  finally {
    globalThis.fetch = saved.fetch;
    if (saved.key === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved.key;
    if (saved.mock === undefined) delete process.env.MOCK_MODE; else process.env.MOCK_MODE = saved.mock;
    clearINaturalistCache(); clearWikipediaCache(); clearCommonsCache();
  }
}
function request(stream = false) {
  return new Request("http://localhost/api/identify", { method: "POST", headers: { "Content-Type": "application/json", ...(stream ? { Accept: "text/event-stream" } : {}) },
    body: JSON.stringify({ images: [{ mimeType: "image/png", data: PNG_BASE64 }] }) });
}
async function identify() {
  const res = await POST(request());
  assert.equal(res.status, 200);
  return AgentIdentifyResponseSchema.parse(await res.json());
}

describe("independent Commons gallery and prose branches", { timeout: 6000 }, () => {
  it("starts Wiki, iNat and Commons together; streams prose while visual review is blocked", async () => {
    const inatStarted = deferred(), wikiStarted = deferred(), commonsStarted = deferred(), reviewStarted = deferred();
    const releaseText = deferred(), releaseReview = deferred(), bodySeen = deferred();
    await transport([[skill], checks(), report()], async state => {
      const response = await POST(request(true));
      const events: AgentStreamEvent[] = [];
      const reading = (async () => {
        const reader = response.body!.getReader();
        let pending = "";
        const decoder = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read(); if (done) break;
          pending += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = pending.indexOf("\n\n")) >= 0) {
            const block = pending.slice(0, end); pending = pending.slice(end + 2);
            const line = block.split("\n").find(line => line.startsWith("data: "));
            if (!line) continue;
            const event = JSON.parse(line.slice(6)) as AgentStreamEvent; events.push(event);
            if (event.type === "answer_delta" && events.filter(e => e.type === "answer_delta").map(e => e.type === "answer_delta" ? e.delta : "").join("").includes("BODY_ONCE")) bodySeen.resolve();
          }
        }
      })();
      try {
        await Promise.all([inatStarted.promise, wikiStarted.promise, commonsStarted.promise, reviewStarted.promise]);
        assert.equal(state.main.length, 2, "prose must wait for text evidence, but image review already runs");
        releaseText.resolve();
        await bodySeen.promise;
        assert.equal(state.main.length, 3);
        assert.ok(!events.some(event => event.type === "final_result"));
        const prompt = JSON.stringify(state.main[2].contents);
        assert.match(prompt, /WIKI_REFERENCE/); assert.doesNotMatch(prompt, /INAT_REFERENCE/);
        assert.match(prompt, /同源/); assert.match(prompt, /仅供正文参考|仅供参考|仅供正文|仅为百科参考/);
        releaseReview.resolve();
        await reading;
        const final = events.findLast(event => event.type === "final_result");
        assert.ok(final?.type === "final_result" && final.kind === "identify");
        if (final?.type !== "final_result" || final.kind !== "identify") return;
        const result = final.data;
        assert.deepEqual(result.identification?.verification.reference_images?.map(image => image.source), Array(3).fill("wikimedia_commons"));
        assert.equal(state.reviews.length, 1); assert.equal(state.main.length, 3);
        assert.equal(events.filter(e => e.type === "answer_delta").map(e => e.type === "answer_delta" ? e.delta : "").join(""), JSON.stringify(JSON.parse(report()[0].text!)));
        assert.equal(result.cumulative_usage?.total_tokens, 480, "three main turns plus one review");
        const review = result.trace_spans?.find(span => span.name === "llm.commons_image_review");
        const prose = result.trace_spans?.find(span => span.name === "llm.turn.3");
        const precheck = result.trace_spans?.find(span => span.name === "tool.lookup_conservation.prepare");
        const inat = result.trace_spans?.find(span => span.name === "tool.verify_inaturalist");
        assert.ok(review && prose && precheck && inat);
        assert.ok(review.start_offset_ms <= prose.start_offset_ms + prose.duration_ms && prose.start_offset_ms <= review.start_offset_ms + review.duration_ms);
        assert.ok(precheck.start_offset_ms <= inat.start_offset_ms + inat.duration_ms);
        assert.ok(!result.trace_spans?.some(span => span.name === "llm.wikipedia_decide"));
      } finally { releaseText.resolve(); releaseReview.resolve(); await reading; }
    }, { inat: async () => { inatStarted.resolve(); await releaseText.promise; }, wiki: async () => { wikiStarted.resolve(); await releaseText.promise; },
      commons: async query => { commonsStarted.resolve(); return json(commonsBody(query)); },
      review: async req => { reviewStarted.resolve(); await releaseReview.promise; return reviewAnswer(req); } });
  });

  it("supplements rejected images once, retaining approved files and never regenerating prose", async () => {
    await transport([[skill], checks(), report()], async state => {
      const result = await identify(), images = result.identification!.verification.reference_images!;
      assert.equal(state.main.length, 3); assert.equal(state.reviews.length, 2);
      assert.equal(images.length, 3); assert.equal(images[0].url, photoUrl(SCI, 1));
      assert.ok(images.slice(1).every(image => image.url.includes("precise")));
      assert.ok(images.every(image => image.source === "wikimedia_commons" && image.author === "Fixture photographer" && image.license));
      const candidateIds = state.reviews.map(req => req.contents.flatMap(c => c.parts).flatMap(p => p.text?.startsWith("候选ID=") ? [p.text] : []));
      assert.ok(candidateIds[1].every(text => !text.includes(`${SCI} 1.jpg`)), "approved/rejected files must not be reviewed twice");
    }, { review: async (req, round) => round === 1 ? { ...reviewAnswer(req, "unsuitable"),
      decisions: reviewAnswer(req, "unsuitable").decisions.map((decision, i) => ({ ...decision, verdict: i === 0 ? "suitable" : "unsuitable" })), retry_queries: ["precise Snow leopard"] } : reviewAnswer(req) });
  });

  it("keeps no photos when all reviews are uncertain, with no Wiki/iNat substitution", async () => {
    await transport([[skill], checks(), report()], async state => {
      const result = await identify();
      assert.equal(result.status, "identified"); assert.equal(state.main.length, 3); assert.ok(state.reviews.length <= 2);
      assert.deepEqual(result.identification?.verification.reference_images, []);
      assert.equal(result.identification?.verification.reference_issue, "no_match");
      assert.equal(result.identification?.verification.reference_image_url, undefined);
    }, { review: async req => ({ ...reviewAnswer(req, "uncertain"), retry_queries: ["precise Snow leopard"] }) });
  });

  it("cancels stale target work and reviews the new species during the repaired report", async () => {
    await transport([[skill], checks(), report(SCI2), report(SCI2)], async state => {
      const result = await identify();
      assert.equal(state.main.length, 4); assert.ok(state.queries.includes(SCI2));
      assert.ok(result.identification?.verification.reference_images?.every(image => image.url.includes("Panthera_onca")));
      assert.equal(result.trace_spans?.filter(span => span.name === "tool.commons_images_prefetch").length, 2);
    });
  });

  it("isolates Commons service errors, without a later serial retry or prose rewrite", async () => {
    await transport([[skill], checks(), report()], async state => {
      const result = await identify();
      assert.equal(result.status, "identified"); assert.equal(state.main.length, 3); assert.equal(state.queries.length, 1);
      assert.equal(state.reviews.length, 0); assert.deepEqual(result.identification?.verification.reference_images, []);
      assert.equal(result.identification?.verification.reference_issue, "search_failed");
    }, { commons: async () => json({}, 503) });
  });

  it("aborts background work on model failure", async () => {
    let imageSignal: AbortSignal | undefined;
    await transport([[skill], checks()], async () => {
      const collector = new TraceCollector({ name: "agent.identify" });
      await assert.rejects(runAgentLoop({ initialContents, profile: "identify", prefetchReferenceGallery: true, traceCollector: collector }));
      assert.equal(imageSignal?.aborted, true);
    }, { model: async index => { if (index === 3) throw new Error("Model transport failed"); }, commons: async (_query, signal) => {
      imageSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }));
    } });
  });
});

describe("review pipeline bounds and identity", { timeout: 1500 }, () => {
  const input = (): ReferenceGalleryInput => ({ scientificName: SCI, commonName: "雪豹", wikipedia: null });
  const approve: ImageReviewer = async (_input, batch) => ({ decisions: batch.map(candidate => ({ id: candidate.id, verdict: "suitable", reason: "匹配" })), retryQueries: [] });
  it("does not display raw candidates when no reviewer is available", async () => {
    clearCommonsCache(); const task = new ReferenceGalleryPrefetch({ signals: [], fetchImpl: async () => json(commonsBody(SCI)) });
    try {
      const result = await task.take(input());
      assert.deepEqual(result?.images, []);
      assert.equal(result?.issue, "review_failed");
    } finally { task.cancel(); }
  });
  it("reviews category files in two distinct batches, retaining previews only for approved IDs", async () => {
    clearCommonsCache();
    const requests: string[] = [], seen: string[] = [];
    const preview = "data:image/webp;base64,AAAA";
    const task = new ReferenceGalleryPrefetch({ signals: [], fetchImpl: async url => {
      const generator = new URL(String(url)).searchParams.get("generator")!;
      requests.push(generator);
      return generator === "search" ? json({ error: { code: "cirrussearch-too-busy-error" } })
        : json(commonsBody(SCI, [1, 2, 3, 4, 5, 6, 7, 8]));
    }, reviewer: async (_target, batch, _signal, round) => {
      seen.push(...batch.map(item => item.image.url));
      return {
        decisions: batch.map(({ id }) => ({ id, verdict: round === 2 ? "suitable" : "uncertain", reason: "审核结果" })),
        retryQueries: ["Snow leopard"],
        previews: new Map(batch.map(({ id }) => [id, preview])),
      };
    } });
    try {
      const result = await task.take(input());
      assert.deepEqual(requests, ["search", "categorymembers"]);
      assert.equal(seen.length, 8);
      assert.equal(new Set(seen).size, 8);
      assert.deepEqual(result?.images.map(image => image.url), [photoUrl(SCI, 7), photoUrl(SCI, 8)]);
      assert.ok(result?.images.every(image => image.preview_data_url === preview));
      assert.equal(result?.issue, undefined);
    } finally { task.cancel(); }
  });
  it("reuses validated name aliases but never a genuinely changed verified taxon", async () => {
    clearCommonsCache(); let requests = 0;
    const task = new ReferenceGalleryPrefetch({ signals: [], reviewer: approve, fetchImpl: async () => { requests++; return json(commonsBody(SCI)); } });
    try {
      assert.equal((await task.take(input()))?.images.length, 3);
      await task.take({ ...input(), scientificName: "Uncia uncia", commonName: "雪山之王", verifiedQuery: SCI, reusedIdentityQuery: SCI });
      assert.equal(requests, 1);
      const changed = await task.take({ ...input(), scientificName: SCI2, verifiedQuery: SCI2, commonName: "美洲豹", reusedIdentityQuery: SCI });
      assert.ok(changed); assert.equal(requests, 2);
    } finally { task.cancel(); }
  });
  it("bounds hanging image work and preserves parent cancellation after prose completes", async () => {
    for (const cancel of [false, true]) {
      clearCommonsCache(); const parent = new AbortController(); let fetchSignal: AbortSignal | undefined;
      const task = new ReferenceGalleryPrefetch({ signals: [parent.signal], reviewer: approve, timeoutMs: 15,
        fetchImpl: async (_input, init) => { fetchSignal = init?.signal as AbortSignal; return new Promise(() => {}); } });
      try {
        const pending = task.take(input()); if (cancel) parent.abort();
        const result = await pending; assert.equal(fetchSignal?.aborted, true);
        if (cancel) assert.equal(result, undefined); else {
          assert.deepEqual(result?.images, []);
          assert.equal(result?.issue, "timeout");
        }
      } finally { task.cancel(); }
    }
  });
  it("rejects unknown and repeated IDs, keeps partial approvals, and stops after two reviews", async () => {
    let rounds = 0; clearCommonsCache();
    const photo = (n: number): ReferenceImage => ({ url: photoUrl(SCI, n), source: "wikimedia_commons", title: `file ${n}` });
    const task = new ReferenceGalleryPrefetch({ signals: [], fetchImpl: async () => json(commonsBody("supplement")), reviewer: async (_input, batch) => {
      rounds++;
      return { decisions: [{ id: "invented", verdict: "suitable", reason: "不应使用" },
        { id: batch[0].id, verdict: "suitable", reason: "重复ID" }, { id: batch[0].id, verdict: "suitable", reason: "重复ID" },
        { id: batch[1].id, verdict: rounds === 1 ? "suitable" : "uncertain", reason: "审核结果" }], retryQueries: ["supplement"] };
    } });
    try {
      const result = await task.take({ ...input(), preloadedCommons: { images: [photo(1), photo(2)], attempts: [] } });
      assert.equal(rounds, 2); assert.deepEqual(result?.images.map(image => image.url), [photoUrl(SCI, 2)]);
    } finally { task.cancel(); }
  });
});
