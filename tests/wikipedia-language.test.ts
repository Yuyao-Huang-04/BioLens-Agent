import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { clearWikipediaCache, lookupWikipediaSummary, type WikipediaLookupPlan } from "../lib/wikipedia";

const plan: WikipediaLookupPlan = {
  preferred_language: "en", query_en: "French Bulldog", query_zh: "法国斗牛犬",
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function page(title: string, language: "en" | "zh") {
  return json({
    type: "standard", title, extract: "Reference summary.",
    thumbnail: { source: "https://example.com/reference.jpg" },
    content_urls: { desktop: { page: `https://${language}.wikipedia.org/wiki/${encodeURIComponent(title)}` } },
  });
}

function transport(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const calls: URL[] = [];
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    return handler(url, init);
  };
  return { calls, fetch: mock };
}

function missing(url: URL) {
  return url.pathname === "/w/api.php" ? json(["query", [], [], []]) : json({}, 404);
}

describe("Wikipedia language routing and fallback", () => {
  beforeEach(clearWikipediaCache);

  it("queries the English title on the English site and stops at the first hit", async () => {
    const mock = transport((url, init) => {
      assert.equal(url.hostname, "en.wikipedia.org");
      assert.equal(decodeURIComponent(url.pathname.split("/").at(-1)!), "French Bulldog");
      assert.equal(new Headers(init?.headers).get("Accept-Language"), "en");
      return page("French Bulldog", "en");
    });
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(result.found, true);
    assert.equal(result.language, "en");
    assert.equal(mock.calls.length, 1);
    if (result.found) assert.equal(result.wikipedia_url, "https://en.wikipedia.org/wiki/French%20Bulldog");
    assert.deepEqual(result.attempts.map(a => [a.language, a.outcome]), [["en", "found"]]);
  });

  it("stops at a Chinese hit without querying the English backup", async () => {
    const mock = transport((url, init) => {
      assert.equal(url.hostname, "zh.wikipedia.org");
      assert.equal(new Headers(init?.headers).get("Accept-Language"), "zh-cn");
      return page("法國鬥牛犬", "zh");
    });
    const result = await lookupWikipediaSummary({ ...plan, preferred_language: "zh" }, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (result.found) assert.equal(result.title, "法国斗牛犬");
    else assert.fail("expected Chinese reference");
  });

  for (const firstLanguage of ["en", "zh"] as const) {
    it(`tries the other language only after ${firstLanguage} direct lookup and search both miss`, async () => {
      const secondLanguage = firstLanguage === "en" ? "zh" : "en";
      const mock = transport(url => url.hostname === `${firstLanguage}.wikipedia.org`
        ? missing(url) : page(secondLanguage === "zh" ? "法国斗牛犬" : "French Bulldog", secondLanguage));
      const result = await lookupWikipediaSummary({ ...plan, preferred_language: firstLanguage }, mock.fetch);
      assert.equal(result.found, true);
      assert.deepEqual(mock.calls.map(url => url.hostname), [
        `${firstLanguage}.wikipedia.org`, `${firstLanguage}.wikipedia.org`, `${secondLanguage}.wikipedia.org`,
      ]);
      assert.deepEqual(result.attempts.map(a => [a.language, a.outcome]), [[firstLanguage, "not_found"], [secondLanguage, "found"]]);
      assert.equal(mock.calls[1].searchParams.get("variant"), firstLanguage === "zh" ? "zh-cn" : null);
    });
  }

  it("reports both languages missing and caches each confirmed miss", async () => {
    const mock = transport(missing);
    const first = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(first.found, false);
    if (!first.found) assert.equal(first.reason, "not_found");
    assert.deepEqual(first.attempts.map(a => a.language), ["en", "zh"]);
    assert.equal(mock.calls.length, 4);
    const second = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 4);
    assert.ok(second.attempts.every(a => a.cached));
  });

  it("keeps cache entries for the same title on different language sites separate", async () => {
    const sameTitle = { ...plan, query_en: "Canis familiaris", query_zh: "Canis familiaris" };
    const mock = transport(url => page(url.hostname === "en.wikipedia.org" ? "Dog" : "犬", url.hostname === "en.wikipedia.org" ? "en" : "zh"));
    const english = await lookupWikipediaSummary(sameTitle, mock.fetch);
    const chinese = await lookupWikipediaSummary({ ...sameTitle, preferred_language: "zh" }, mock.fetch);
    assert.ok(english.found && english.title === "Dog");
    assert.ok(chinese.found && chinese.title === "犬");
    assert.equal(mock.calls.length, 2);
    const cached = await lookupWikipediaSummary(sameTitle, mock.fetch);
    assert.ok(cached.found && cached.cached && cached.title === "Dog");
    assert.equal(mock.calls.length, 2);
  });

  it("records a 429 and Retry-After without switching sites or classifying it as a missing article", async () => {
    const mock = transport(() => json({ error: "rate limit" }, 429, { "Retry-After": "30" }));
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    assert.equal(result.found, false);
    if (!result.found) {
      assert.equal(result.reason, "rate_limited");
      assert.equal(result.http_status, 429);
      assert.equal(result.retry_after_seconds, 30);
    }
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].outcome, "rate_limited");
  });

  it("handles server errors without switching languages", async () => {
    const mock = transport(() => json({}, 503, { "Retry-After": "10" }));
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (!result.found) {
      assert.equal(result.reason, "http_error");
      assert.equal(result.http_status, 503);
      assert.equal(result.retry_after_seconds, 10);
    } else assert.fail("expected service error");
  });

  it("distinguishes timeouts from missing articles and does not switch languages", async () => {
    const mock = transport(() => { throw new DOMException("Timed out", "TimeoutError"); });
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (!result.found) assert.equal(result.reason, "timeout");
    else assert.fail("expected timeout");
  });

  it("does not cache network failures or mask a later successful response", async () => {
    let fail = true;
    const mock = transport(() => {
      if (fail) throw new Error("Connection reset");
      return page("French Bulldog", "en");
    });
    const first = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (!first.found) assert.equal(first.reason, "network_error");
    else assert.fail("expected network error");
    fail = false;
    const next = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 2);
    assert.ok(next.found && !next.cached);
  });

  it("classifies an aborted response body as a timeout rather than invalid JSON", async () => {
    const mock = transport(() => {
      const response = page("French Bulldog", "en");
      response.json = async () => { throw new DOMException("Body aborted", "AbortError"); };
      return response;
    });
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (!result.found) assert.equal(result.reason, "timeout");
    else assert.fail("expected timeout");
  });

  it("does not treat invalid JSON as a language mismatch", async () => {
    const mock = transport(() => new Response("<html>service error</html>", { status: 200 }));
    const result = await lookupWikipediaSummary(plan, mock.fetch);
    assert.equal(mock.calls.length, 1);
    if (!result.found) assert.equal(result.reason, "invalid_response");
    else assert.fail("expected invalid response");
  });
});
