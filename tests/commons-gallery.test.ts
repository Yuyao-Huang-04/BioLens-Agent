import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { collectReferenceGallery } from "../lib/reference-gallery";
import type { INaturalistVerifyResult } from "../lib/inaturalist";
import { getReferenceImages, referenceImageKey, wikimediaFileName } from "../lib/reference-images";
import { searchCommonsImages, clearCommonsCache } from "../lib/wikimedia-commons";
import { clearWikipediaCache, type WikipediaLookupResult } from "../lib/wikipedia";

type FileInfo = { mime?: string; width?: number; height?: number; url?: string; thumburl?: string;
  extmetadata?: Record<string, { value: string }> };
function file(name: string, index: number, extra: FileInfo = {}) {
  const encoded = encodeURIComponent(name.replace(/ /g, "_"));
  return { title: `File:${name}`, index, imageinfo: [{
    url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${encoded}`,
    thumburl: `https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/${encoded}/960px-${encoded}`,
    descriptionurl: `https://commons.wikimedia.org/wiki/File:${encoded}`,
    mime: "image/jpeg", width: 1200, height: 900,
    extmetadata: { Artist: { value: '<a href="/wiki/User:Example">Example &amp; Author</a>' },
      LicenseShortName: { value: "CC BY-SA 4.0" }, LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0/" } },
    ...extra,
  }] };
}
const files = [1, 2, 3, 4].map((n) => file(`Monstera deliciosa ${n}.jpg`, n));
function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }); }
function transport(data: unknown = { batchcomplete: true, query: { pages: files } }) {
  const calls: URL[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.hostname, "commons.wikimedia.org"); calls.push(url); return json(data);
  };
  return { calls, fetcher };
}
const wikiImageUrl = "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Monstera_deliciosa_1.jpg/600px-Monstera_deliciosa_1.jpg";
function wiki(image = true): WikipediaLookupResult {
  return { found: true, cached: false, language: "en", query: "Monstera deliciosa", title: "Monstera deliciosa",
    wikipedia_url: "https://en.wikipedia.org/wiki/Monstera_deliciosa", reference_image_url: image ? wikiImageUrl : undefined, attempts: [] };
}
const missingWiki: WikipediaLookupResult = { found: false, reason: "not_found", language: "en", query: "Monstera deliciosa", cached: false, attempts: [] };

beforeEach(() => { clearCommonsCache(); clearWikipediaCache(); });

describe("Commons species photo search", () => {
  it("requests ranked bitmap files, thumbnails and attribution metadata", async () => {
    const api = transport();
    const result = await searchCommonsImages(["Monstera deliciosa"], 3, [], api.fetcher);
    assert.equal(result.images.length, 3);
    const params = api.calls[0].searchParams;
    assert.equal(params.get("gsrsearch"), '"Monstera deliciosa" filetype:bitmap');
    assert.equal(params.get("gsrnamespace"), "6");
    assert.equal(params.get("iiurlwidth"), "960");
    assert.ok(params.get("iiprop")?.includes("extmetadata"));
    assert.equal(result.images[0].author, "Example & Author");
    assert.equal(result.images[0].license, "CC BY-SA 4.0");
    assert.ok(result.images[0].page_url?.startsWith("https://commons.wikimedia.org/wiki/File:"));
  });

  it("puts exact species-name matches ahead of related species and generic filenames", async () => {
    const api = transport({ query: { pages: [file("Monstera adansonii.jpg", 1), file("Monstera deliciosa detail.jpg", 8), file("Monstera deliciosa leaf.jpg", 9)] } });
    const result = await searchCommonsImages(["Monstera deliciosa"], 2, [], api.fetcher);
    assert.deepEqual(result.images.map((image) => image.title), ["Monstera deliciosa detail.jpg", "Monstera deliciosa leaf.jpg"]);
  });

  it("preserves Chinese names when ranking results", async () => {
    const api = transport({ query: { pages: [file("无关照片.jpg", 1), file("龟背竹叶片.jpg", 5)] } });
    const result = await searchCommonsImages(["龟背竹"], 1, [], api.fetcher);
    assert.equal(result.images[0].title, "龟背竹叶片.jpg");
  });

  it("filters diagrams, unsupported formats, tiny files and unsafe image URLs", async () => {
    const api = transport({ query: { pages: [
      file("Monstera deliciosa diagram.jpg", 1), file("video.webm", 2, { mime: "video/webm" }),
      file("vector.svg", 3, { mime: "image/svg+xml" }), file("tiny.jpg", 4, { width: 80 }),
      file("unsafe.jpg", 5, { thumburl: "javascript:alert(1)", url: "https://other.example/photo.jpg" }),
      file("Monstera deliciosa real.jpg", 6),
    ] } });
    const result = await searchCommonsImages(["Monstera deliciosa"], 1, [], api.fetcher);
    assert.equal(result.images[0].title, "Monstera deliciosa real.jpg");
  });

  it("deduplicates original and thumbnail URLs and excludes the Wikipedia file", async () => {
    const duplicate = file("Monstera deliciosa 2.jpg", 3);
    const api = transport({ query: { pages: [files[0], files[1], duplicate, files[2]] } });
    const result = await searchCommonsImages(["Monstera deliciosa"], 2, [wikiImageUrl], api.fetcher);
    assert.deepEqual(result.images.map((image) => image.title), ["Monstera deliciosa 2.jpg", "Monstera deliciosa 3.jpg"]);
    assert.equal(wikimediaFileName(wikiImageUrl), "Monstera deliciosa 1.jpg");
    assert.equal(referenceImageKey({ url: wikiImageUrl }), referenceImageKey({ url: files[0].imageinfo[0].url }));
  });

  it("reuses cached candidates while applying new exclusion rules", async () => {
    const api = transport();
    const first = await searchCommonsImages(["Monstera deliciosa"], 3, [], api.fetcher);
    const second = await searchCommonsImages(["Monstera deliciosa"], 2, [first.images[0].url], api.fetcher);
    assert.equal(api.calls.length, 1);
    assert.equal(second.attempts[0].cached, true);
    assert.notEqual(second.images[0].file_name, first.images[0].file_name);
  });

  it("tries another model-provided name when no usable files are found", async () => {
    const queries: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input)); queries.push(url.searchParams.get("gsrsearch")!);
      return json(queries.length === 1 ? { batchcomplete: true } : { query: { pages: files } });
    };
    const result = await searchCommonsImages(["No images", "Monstera deliciosa"], 3, [], fetcher);
    assert.equal(queries.length, 2);
    assert.equal(result.images.length, 3);
  });

  it("distinguishes service errors, avoids alias retries, and does not cache failures", async () => {
    for (const status of [429, 503]) {
      clearCommonsCache();
      let calls = 0;
      const failed: typeof fetch = async () => { calls++; return json({}, status); };
      const result = await searchCommonsImages(["Monstera deliciosa", "龟背竹"], 3, [], failed);
      assert.equal(calls, 1);
      assert.equal(result.attempts[0].outcome, status === 429 ? "rate_limited" : "http_error");
      const recovered = await searchCommonsImages(["Monstera deliciosa"], 3, [], transport().fetcher);
      assert.equal(recovered.images.length, 3);
      assert.equal(recovered.attempts[0].cached, false);
    }
  });

  it("handles timeouts and malformed API bodies without throwing", async () => {
    const timeout: typeof fetch = async () => { throw new DOMException("timeout", "TimeoutError"); };
    assert.equal((await searchCommonsImages(["taxon"], 3, [], timeout)).attempts[0].outcome, "timeout");
    const invalid: typeof fetch = async () => new Response("not json");
    assert.equal((await searchCommonsImages(["taxon"], 3, [], invalid)).attempts[0].outcome, "invalid_response");
    const lag = await searchCommonsImages(["taxon"], 3, [], async () =>
      new Response(JSON.stringify({ error: { code: "maxlag" } }), { headers: { "Retry-After": "60" } }));
    assert.deepEqual(lag.attempts.map(a => a.outcome), ["maxlag"]);
  });

  it("recovers once from malformed JSON with a smaller search and the same query", async () => {
    const limits: string[] = [];
    const recovered = await searchCommonsImages(["Monstera deliciosa"], 3, [], async input => {
      limits.push(new URL(String(input)).searchParams.get("gsrlimit")!);
      return limits.length === 1 ? new Response("<html>") : json({ query: { pages: files } });
    });
    assert.deepEqual(limits, ["12", "6"]);
    assert.deepEqual(recovered.attempts.map(a => a.outcome), ["invalid_response", "found"]);
    assert.equal(recovered.images.length, 3);
  });

  it("respects cancellation during the database lag backoff", async () => {
    const controller = new AbortController();
    const pending = searchCommonsImages(["taxon", "alias"], 3, [], async () =>
      json({ error: { code: "maxlag" } }), controller.signal);
    setTimeout(() => controller.abort(), 15);
    assert.deepEqual((await pending).attempts.map(a => a.outcome), ["maxlag"]);
  });

  it("uses the taxon's own file category when CirrusSearch is busy and isolates the cache", async () => {
    const requests: URL[] = [];
    const api: typeof fetch = async input => {
      const url = new URL(String(input)); requests.push(url);
      return url.searchParams.get("generator") === "categorymembers" ? json({ query: { pages: files } })
        : json({ error: { code: "cirrussearch-too-busy-error" } });
    };
    const result = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "龟背竹",
      queries: ["Swiss cheese plant"], wikipedia: null }, api);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].searchParams.get("gcmtitle"), "Category:Monstera deliciosa");
    assert.equal(requests[1].searchParams.get("gcmtype"), "file");
    assert.equal(result.commons.attempts[1].category, true);
    assert.equal(result.images.length, 3);
    const normal = await searchCommonsImages(["Monstera deliciosa"], 3, [], transport().fetcher);
    assert.equal(normal.attempts[0].cached, false);
  });

  it("does not broaden a named breed to a generic category when search is busy", async () => {
    const api = transport({ error: { code: "cirrussearch-too-busy-error" } });
    await collectReferenceGallery({ scientificName: "Canis familiaris", commonName: "法国斗牛犬",
      queries: ["French Bulldog", "Canis familiaris"], wikipedia: null }, api.fetcher);
    assert.equal(api.calls[1].searchParams.get("gcmtitle"), "Category:French Bulldog");
    assert.equal(api.calls.length, 2);
  });
});

describe("Commons-only gallery candidate collection", () => {
  const inaturalist: INaturalistVerifyResult = {
    verified: true, cached: false, taxon_id: 122521, matched_name: "Monstera deliciosa",
    reference_image_url: "https://example.com/inat-default.jpg",
  };

  it("ignores iNaturalist photos and never makes a photo-only Wikipedia request", async () => {
    const api = transport();
    const result = await collectReferenceGallery({
      scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia: null,
      inaturalist, useINaturalistReference: true,
    }, api.fetcher);
    assert.deepEqual(result.images.map(image => image.source), Array(3).fill("wikimedia_commons"));
    assert.ok(result.images.every(image => image.url !== inaturalist.reference_image_url));
    assert.equal(result.wikipedia, null);
    assert.equal(result.extraWikipediaDuration, 0);
    assert.equal(api.calls.length, 1);
  });

  it("keeps all three slots for Commons even when Wikipedia has a head image", async () => {
    const result = await collectReferenceGallery({
      scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia: wiki(),
      inaturalist, useINaturalistReference: false,
    }, transport().fetcher);
    assert.deepEqual(result.images.map(image => image.source), Array(3).fill("wikimedia_commons"));
  });

  it("returns no photo when Commons is unavailable, without substituting upstream photos", async () => {
    const result = await collectReferenceGallery({
      scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia: null,
      inaturalist, useINaturalistReference: true,
    }, transport({}).fetcher);
    assert.deepEqual(result.images, []);
  });

  it("does not discard an independently found Commons file merely because Wikipedia also uses it", async () => {
    const result = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia: wiki() }, transport().fetcher);
    assert.deepEqual(result.images.map((image) => image.source), Array(3).fill("wikimedia_commons"));
    assert.equal(referenceImageKey(result.images[0]), referenceImageKey({ url: wikiImageUrl }));
    assert.equal(result.images[1].title, "Monstera deliciosa 2.jpg");
  });

  it("uses three Commons photos when Wikipedia has no entry or no image", async () => {
    for (const wikipedia of [missingWiki, wiki(false)]) {
      const result = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia }, transport().fetcher);
      assert.equal(result.images.length, 3);
      assert.ok(result.images.every((image) => image.source === "wikimedia_commons"));
    }
  });

  it("only calls Commons when earlier textual enrichment was skipped", async () => {
    const calls: URL[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input)); calls.push(url);
      return json(url.hostname === "commons.wikimedia.org" ? { query: { pages: files } }
        : { title: "龟背竹", thumbnail: { source: wikiImageUrl }, content_urls: { desktop: { page: "https://zh.wikipedia.org/wiki/龟背竹" } } });
    };
    const result = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "龟背竹", wikipedia: null }, fetcher);
    assert.ok(calls.every(url => url.hostname === "commons.wikimedia.org"));
    assert.equal(result.images[0].source, "wikimedia_commons");
    assert.equal(result.images.length, 3);
  });

  it("keeps specific model-generated names ahead of the base species when searching Commons", async () => {
    const api = transport();
    await collectReferenceGallery({ scientificName: "Canis familiaris", commonName: "法斗", wikipedia: wiki(),
      wikipediaPlan: { preferred_language: "en", query_en: "French Bulldog", query_zh: "法国斗牛犬" } }, api.fetcher);
    assert.ok(api.calls[0].searchParams.get("gsrsearch")?.includes('"French Bulldog"'));
  });

  it("avoids generic domesticated Latin binomials in Commons queries when a specific breed common name exists", async () => {
    const api = transport({ query: { pages: [file("法国斗牛犬 1.jpg", 1), file("法国斗牛犬 2.jpg", 2)] } });
    await collectReferenceGallery({
      scientificName: "Canis lupus familiaris",
      commonName: "法国斗牛犬",
      wikipedia: missingWiki,
      useINaturalistReference: false,
    }, api.fetcher);
    assert.ok(api.calls.length >= 1);
    assert.ok(api.calls.every((url) => !url.searchParams.get("gsrsearch")?.includes("Canis")));
    assert.ok(api.calls[0].searchParams.get("gsrsearch")?.includes('"法国斗牛犬"'));
  });

  it("retains available photos and never invents fillers when services return too few", async () => {
    const single = transport({ query: { pages: [files[0]] } });
    const result = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "", wikipedia: missingWiki }, single.fetcher);
    assert.equal(result.images.length, 1);
    clearCommonsCache();
    const noCommons: typeof fetch = async () => json({}, 503);
    const onlyWiki = await collectReferenceGallery({ scientificName: "Monstera deliciosa", commonName: "", wikipedia: wiki() }, noCommons);
    assert.deepEqual(onlyWiki.images, []);
  });

  it("keeps old single-image saved reports readable", () => {
    const images = getReferenceImages({ source: "inaturalist", reference_image_url: "https://example.com/old.jpg", reference_source: "inaturalist", taxon_id: 123 });
    assert.equal(images.length, 1);
    assert.equal(images[0].source, "inaturalist");
    assert.equal(images[0].page_url, "https://www.inaturalist.org/taxa/123");
  });
});
