import { setTimeout as delay } from "node:timers/promises";
import type { ReferenceImage } from "./schema";
import { referenceImageKey } from "./reference-images";

const COMMONS_API = "https://commons.wikimedia.org/w/api.php";
const CACHE_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5000;

type CommonsFailure = "not_found" | "timeout" | "rate_limited" | "http_error" | "invalid_response" | "network_error" | "maxlag" | "api_error";
export type CommonsAttempt = { query: string; outcome: "found" | CommonsFailure; cached: boolean; code?: string; category?: boolean };
type QueryMode = "search" | "compact" | "category";
type QueryResult = Omit<CommonsAttempt, "query"> & { images: ReferenceImage[]; retryAfterMs?: number };
type RawFile = {
  title?: string;
  index?: number;
  imageinfo?: Array<{
    url?: string; thumburl?: string; descriptionurl?: string;
    width?: number; height?: number; mime?: string;
    extmetadata?: Record<string, { value?: string }>;
  }>;
};

const globalForCommons = globalThis as typeof globalThis & {
  __bioLensCommonsCache?: Map<string, { expires: number; result: QueryResult }>;
};

function cache() {
  return globalForCommons.__bioLensCommonsCache ??= new Map();
}

export function clearCommonsCache() { cache().clear(); }

function plainText(value: string = ""): string {
  return value.replace(/<[^>]*>/g, " ").replace(/&(?:amp|quot|apos|lt|gt|nbsp|#\d+|#x[\da-f]+);/gi, (entity) => {
    const named: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()];
    const number = entity.startsWith("&#x") ? parseInt(entity.slice(3), 16) : parseInt(entity.slice(2), 10);
    return Number.isFinite(number) && number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : "";
  }).replace(/\s+/g, " ").trim().slice(0, 600);
}

function httpsUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : undefined;
  } catch { return undefined; }
}

function normalized(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function parseFiles(raw: unknown, query: string): ReferenceImage[] | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as { error?: unknown; query?: { pages?: RawFile[] | Record<string, RawFile> }; batchcomplete?: unknown };
  if (data.error) return null;
  if (!data.query?.pages) return "batchcomplete" in data ? [] : null;
  const pages = Array.isArray(data.query.pages) ? data.query.pages : Object.values(data.query.pages);
  return pages.flatMap((page, offset) => {
    const info = page.imageinfo?.[0];
    if (!page.title || !info || !/^image\/(?:jpeg|png|webp|avif)$/.test(info.mime ?? "")) return [];
    const url = httpsUrl(info.thumburl) ?? httpsUrl(info.url);
    if (!url || !/(^|\.)wikimedia\.org$/.test(new URL(url).hostname)) return [];
    const description = plainText(info.extmetadata?.ImageDescription?.value);
    const label = `${page.title} ${description}`;
    if (/\b(?:distribution map|diagram|illustration|drawing|logo|icon|herbarium)\b|分布图|示意图/i.test(label)) return [];
    if ((info.width && info.width < 200) || (info.height && info.height < 200)) return [];
    const name = normalized(query);
    const titleMatch = normalized(page.title).includes(name);
    const descriptionMatch = normalized(description).includes(name);
    const relevance = (titleMatch ? 100 : 0) + (descriptionMatch ? 35 : 0) - (page.index ?? offset + 1);
    return [{ relevance, image: {
      url, original_url: httpsUrl(info.url), title: page.title.replace(/^File:/, ""),
      file_name: page.title, source: "wikimedia_commons" as const,
      page_url: httpsUrl(info.descriptionurl) ?? `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title)}`,
      author: plainText(info.extmetadata?.Artist?.value) || undefined,
      license: plainText(info.extmetadata?.LicenseShortName?.value) || undefined,
      license_url: httpsUrl(info.extmetadata?.LicenseUrl?.value),
    } }];
  }).sort((a, b) => b.relevance - a.relevance).map(({ image }) => image);
}

async function searchQuery(
  query: string,
  fetchImpl: typeof fetch,
  externalSignal?: AbortSignal,
  mode: QueryMode = "search",
): Promise<QueryResult> {
  if (externalSignal?.aborted) {
    return { images: [], outcome: "timeout", cached: false };
  }
  const key = JSON.stringify([mode, query.toLowerCase()]);
  const stored = cache().get(key);
  if (stored && stored.expires > Date.now()) return { ...stored.result, cached: true };
  const params = new URLSearchParams({
    action: "query",
    ...(mode === "category" ? {
      generator: "categorymembers", gcmtitle: `Category:${query}`, gcmtype: "file", gcmlimit: "24",
    } : {
      generator: "search", gsrsearch: `"${query.replace(/["\\]/g, " ")}" filetype:bitmap`,
      gsrnamespace: "6", gsrlimit: mode === "compact" ? "6" : "12",
    }),
    prop: "imageinfo", iiprop: "url|size|mime|extmetadata",
    iiurlwidth: "960", iiextmetadatafilter: "Artist|LicenseShortName|LicenseUrl|ImageDescription",
    iiextmetadatalanguage: "en", format: "json", formatversion: "2", maxlag: "5",
  });
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${COMMONS_API}?${params}`, {
      headers: { Accept: "application/json", "User-Agent": "BioLensAgent/2.0 (species reference photos)" },
      signal: controller.signal,
    });
    if (!response.ok) return { images: [], outcome: response.status === 429 ? "rate_limited" : "http_error", cached: false };
    let raw: unknown;
    try { raw = await response.json(); } catch (error) {
      if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) throw error;
      return { images: [], outcome: "invalid_response", code: "invalid_json", cached: false };
    }
    // The Action API may return an error object with HTTP 200. Never cache it as an empty search.
    const apiError = (raw as { error?: { code?: unknown } } | null)?.error;
    if (apiError) {
      const code = typeof apiError.code === "string" && /^[\w.-]{1,80}$/.test(apiError.code) ? apiError.code : "unknown";
      if (code === "maxlag") {
        const header = response.headers.get("retry-after");
        const wait = !header ? 5000 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
        return { images: [], outcome: "maxlag", code, cached: false, retryAfterMs: Math.max(5000, wait || 0) };
      }
      return { images: [], outcome: code === "ratelimited" ? "rate_limited" : "api_error", code, cached: false };
    }
    const images = parseFiles(raw, query);
    if (!images) return { images: [], outcome: "invalid_response", code: "missing_pages", cached: false };
    const result: QueryResult = { images, outcome: images.length ? "found" : "not_found", cached: false };
    if (mode !== "compact") {
      if (cache().size >= 200) cache().delete(cache().keys().next().value!);
      cache().set(key, { expires: Date.now() + CACHE_TTL_MS, result });
    }
    return result;
  } catch (error) {
    return { images: [], cached: false, outcome: controller.signal.aborted ||
      (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) ? "timeout" : "network_error" };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function searchCommonsImages(
  queries: string[],
  limit = 3,
  excludeUrls: string[] = [],
  fetchImpl: typeof fetch = fetch,
  externalSignal?: AbortSignal,
  fallback?: { category: string; categoryOnly?: boolean },
): Promise<{ images: ReferenceImage[]; attempts: CommonsAttempt[] }> {
  const names = [...new Set(queries.map((name) => name.trim().slice(0, 120)).filter(Boolean))].slice(0, 3);
  const seen = new Set(excludeUrls.map((url) => referenceImageKey({ url })));
  const images: ReferenceImage[] = [];
  const attempts: CommonsAttempt[] = [];
  let retried = false;
  const request = async (query: string, mode: QueryMode) => {
    const result = await searchQuery(query, fetchImpl, externalSignal, mode);
    attempts.push({ query, outcome: result.outcome, cached: result.cached, ...(result.code && { code: result.code }),
      ...(mode === "category" && { category: true }) });
    return result;
  };
  const addImages = (result: QueryResult) => {
    for (const image of result.images) {
      const key = referenceImageKey(image);
      if (seen.has(key)) continue;
      seen.add(key);
      images.push(image);
      if (images.length >= limit) break;
    }
  };
  for (const query of fallback?.categoryOnly ? [] : names) {
    let result = await request(query, "search");
    // One recovery request per batch, never a burst of aliases on an overloaded service.
    const wait = result.retryAfterMs ?? 300;
    if (!retried && wait <= 8000 && !externalSignal?.aborted &&
      ["invalid_response", "timeout", "network_error", "maxlag"].includes(result.outcome)) {
      retried = true;
      await delay(wait, undefined, { signal: externalSignal }).catch(() => {});
      if (externalSignal?.aborted) break;
      result = await request(query, "compact");
    }
    addImages(result);
    if (images.length >= limit || !["found", "not_found"].includes(result.outcome)) break;
  }
  // CirrusSearch can be saturated while exact category membership is available.
  // Never use a category to bypass rate limiting, database lag or cancellation.
  const busy = attempts.at(-1)?.code === "cirrussearch-too-busy-error";
  const empty = attempts.length > 0 && attempts.every(attempt => attempt.outcome === "not_found");
  const category = (fallback?.category || names[0])?.trim().slice(0, 120);
  if (category && !externalSignal?.aborted && images.length < limit &&
      (busy || fallback?.categoryOnly || (fallback && empty))) {
    addImages(await request(category, "category"));
  }
  return { images, attempts };
}
