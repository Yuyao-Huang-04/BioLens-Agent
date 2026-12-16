import { toSimplifiedChinese } from "./zh-simplify";

const TIMEOUT_MS = 3500;
const MAX_CACHE_ENTRIES = 200;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function stripHtmlTags(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}

function webUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function toSimplifiedWikiUrl(url: string): string {
  return url.replace(
    /^(https?:\/\/zh\.wikipedia\.org)\/wiki\//i,
    "$1/zh-cn/",
  );
}

const DOMESTICATED_SCIENTIFIC_NAMES = new Set([
  "canis lupus familiaris",
  "canis familiaris",
  "felis catus",
  "felis silvestris catus",
  "oryctolagus cuniculus",
  "cavia porcellus",
  "mesocricetus auratus",
  "equus ferus caballus",
  "equus caballus",
  "carassius auratus",
  "cyprinus rubrofuscus",
  "melopsittacus undulatus",
  "gallus gallus domesticus",
  "columba livia domestica",
  "bos taurus",
  "sus scrofa domesticus",
  "ovis aries",
  "capra hircus",
]);

export function isDomesticatedSpecies(scientificName: string): boolean {
  const normalized = scientificName.trim().toLowerCase().replace(/\s+/g, " ");
  return DOMESTICATED_SCIENTIFIC_NAMES.has(normalized);
}

export type WikipediaLanguage = "zh" | "en";

export type WikipediaLookupPlan = {
  preferred_language: WikipediaLanguage;
  query_zh: string;
  query_en: string;
};

type WikipediaFailureReason = "empty_query" | "not_found" | "timeout" |
  "network_error" | "rate_limited" | "http_error" | "invalid_response";

export type WikipediaLookupAttempt = {
  language: WikipediaLanguage;
  query: string;
  outcome: "found" | WikipediaFailureReason;
  cached: boolean;
  http_status?: number;
  retry_after_seconds?: number;
};

type WikipediaPageResult = {
  language: WikipediaLanguage;
  query: string;
  cached: boolean;
} & (
  | {
      found: true;
      title: string;
      summary_excerpt?: string;
      page_id?: number;
      canonical_title?: string;
      revision?: number;
      reference_image_url?: string;
      wikipedia_url: string;
    }
  | {
      found: false;
      reason: WikipediaFailureReason;
      http_status?: number;
      retry_after_seconds?: number;
    });

export type WikipediaLookupResult = WikipediaPageResult & {
  attempts: WikipediaLookupAttempt[];
};

type CacheEntry = {
  expiresAt: number;
  value: WikipediaPageResult;
};

const globalForWiki = globalThis as typeof globalThis & {
  __bioLensWikiCache?: Map<string, CacheEntry>;
};

function getCacheMap(): Map<string, CacheEntry> {
  if (!globalForWiki.__bioLensWikiCache) {
    globalForWiki.__bioLensWikiCache = new Map<string, CacheEntry>();
  }
  return globalForWiki.__bioLensWikiCache;
}

export function clearWikipediaCache(): void {
  getCacheMap().clear();
}

function getCached(key: string): WikipediaPageResult | null {
  const cache = getCacheMap();
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key: string, value: WikipediaPageResult): void {
  const cache = getCacheMap();
  const now = Date.now();

  for (const [k, entry] of cache.entries()) {
    if (now > entry.expiresAt) {
      cache.delete(k);
    }
  }

  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (typeof oldestKey === "string") {
      cache.delete(oldestKey);
    } else {
      break;
    }
  }

  cache.set(key, {
    expiresAt: now + CACHE_TTL_MS,
    value,
  });
}

class WikipediaFetchError extends Error {
  constructor(
    readonly reason: WikipediaFailureReason,
    readonly httpStatus?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(reason);
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value);
  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt)
    ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : undefined;
}

async function fetchJsonWithTimeout(
  url: string,
  language: WikipediaLanguage,
  fetchImpl: typeof fetch,
  timeoutMs: number = TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<{ status: number; data: unknown }> {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Accept-Language": language === "zh" ? "zh-cn" : "en",
        "User-Agent": "BioLensAgent/2.0 (+https://github.com/biolens-agent)",
      },
      signal: controller.signal,
    });
    if (res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new WikipediaFetchError(
        res.status === 429 ? "rate_limited" : "http_error",
        res.status,
        parseRetryAfter(res.headers.get("Retry-After")),
      );
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      if (timedOut || externalSignal?.aborted || (err instanceof Error && ["AbortError", "TimeoutError"].includes(err.name))) {
        throw new WikipediaFetchError("timeout");
      }
      throw new WikipediaFetchError("invalid_response", res.status);
    }
    return { status: res.status, data };
  } catch (err) {
    if (err instanceof WikipediaFetchError) throw err;
    const aborted = err instanceof Error && ["AbortError", "TimeoutError"].includes(err.name);
    throw new WikipediaFetchError(timedOut || externalSignal?.aborted || aborted ? "timeout" : "network_error");
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

type RawWikiSummary = {
  pageid?: number;
  revision?: number | string;
  type?: string;
  title?: string;
  displaytitle?: string;
  titles?: { display?: string; normalized?: string };
  extract?: string;
  thumbnail?: { source?: string };
  originalimage?: { source?: string };
  content_urls?: {
    desktop?: { page?: string };
    mobile?: { page?: string };
  };
};

function parseSummaryPayload(
  raw: unknown,
  fallbackTitle: string,
  language: WikipediaLanguage,
): WikipediaPageResult | null {
  if (!raw || typeof raw !== "object") return null;
  const summary = raw as RawWikiSummary;
  if (summary.type === "disambiguation" || !summary.title) {
    return null;
  }

  const rawTitle =
    stripHtmlTags(summary.displaytitle ?? summary.titles?.display ?? "") ||
    summary.title.trim() ||
    fallbackTitle;
  const title = language === "zh" ? toSimplifiedChinese(rawTitle) : rawTitle;
  const rawExtract = typeof summary.extract === "string"
    ? stripHtmlTags(summary.extract).replace(/\s+/g, " ").trim().slice(0, 1600)
    : "";
  const summaryExcerpt = rawExtract
    ? (language === "zh" ? toSimplifiedChinese(rawExtract) : rawExtract)
    : undefined;
  const imageUrl =
    webUrl(summary.thumbnail?.source) ||
    webUrl(summary.originalimage?.source) ||
    undefined;
  const rawPageUrl =
    webUrl(summary.content_urls?.desktop?.page) ||
    webUrl(summary.content_urls?.mobile?.page) ||
    `https://${language}.wikipedia.org/wiki/${encodeURIComponent(title)}`;
  const pageUrl = language === "zh" ? toSimplifiedWikiUrl(rawPageUrl) : rawPageUrl;

  return {
    found: true,
    cached: false,
    language,
    query: fallbackTitle,
    title,
    canonical_title: summary.title,
    ...(Number.isSafeInteger(summary.pageid) && Number(summary.pageid)>0 ? {page_id:summary.pageid} : {}),
    ...(Number.isSafeInteger(Number(summary.revision)) && Number(summary.revision)>0 ? {revision:Number(summary.revision)} : {}),
    ...(summaryExcerpt ? { summary_excerpt: summaryExcerpt } : {}),
    reference_image_url: imageUrl,
    wikipedia_url: pageUrl,
  };
}

/**
 * Look up one language. Cache only definitive results, separately by language.
 */
async function lookupWikipediaPage(
  query: string,
  language: WikipediaLanguage,
  fetchImpl: typeof fetch,
  externalSignal?: AbortSignal,
): Promise<WikipediaPageResult> {
  const cleaned = query.trim();
  const base = { language, query: cleaned, cached: false };
  if (!cleaned) {
    return { ...base, found: false, reason: "empty_query" };
  }

  if (externalSignal?.aborted) {
    return { ...base, found: false, reason: "timeout" };
  }

  const cacheKey = `${language}:${cleaned.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return { ...cached, cached: true };
  }

  try {
    const wikiBase = `https://${language}.wikipedia.org`;
    const summaryBase = `${wikiBase}/api/rest_v1/page/summary`;
    const directUrl = `${summaryBase}/${encodeURIComponent(cleaned)}`;
    const directRes = await fetchJsonWithTimeout(directUrl, language, fetchImpl, TIMEOUT_MS, externalSignal);

    if (directRes.status !== 404) {
      const parsed = parseSummaryPayload(directRes.data, cleaned, language);
      if (parsed) {
        setCached(cacheKey, parsed);
        return parsed;
      }
    }

    // Fallback via OpenSearch when exact title 404s or hits disambiguation
    const searchUrl = `${wikiBase}/w/api.php?action=opensearch&search=${encodeURIComponent(cleaned)}&limit=3${language === "zh" ? "&variant=zh-cn" : ""}&format=json`;
    const searchRes = await fetchJsonWithTimeout(searchUrl, language, fetchImpl, TIMEOUT_MS, externalSignal);
    if (searchRes.status !== 404 &&
      (!Array.isArray(searchRes.data) || !Array.isArray(searchRes.data[1]))) {
      throw new WikipediaFetchError("invalid_response", searchRes.status);
    }

    if (Array.isArray(searchRes.data) && Array.isArray(searchRes.data[1])) {
      const titles = searchRes.data[1] as unknown[];
      const candidateTitle = titles.find(
        (t): t is string => typeof t === "string" && t.trim().length > 0,
      );

      if (candidateTitle && candidateTitle.trim() !== cleaned) {
        const subRes = await fetchJsonWithTimeout(
          `${summaryBase}/${encodeURIComponent(candidateTitle.trim())}`,
          language,
          fetchImpl,
          TIMEOUT_MS,
          externalSignal,
        );
        if (subRes.status !== 404) {
          const parsed = parseSummaryPayload(subRes.data, candidateTitle.trim(), language);
          if (parsed) {
            setCached(cacheKey, parsed);
            return parsed;
          }
        }
      }
    }

    const notFound: WikipediaPageResult = {
      ...base,
      found: false,
      reason: "not_found",
    };
    setCached(cacheKey, notFound);
    return notFound;
  } catch (err) {
    const failure = err instanceof WikipediaFetchError
      ? err : new WikipediaFetchError("network_error");
    return {
      ...base,
      found: false,
      reason: failure.reason,
      http_status: failure.httpStatus,
      retry_after_seconds: failure.retryAfterSeconds,
    };
  }
}

/** Try the preferred language, then the other language only after a confirmed miss. */
export async function lookupWikipediaSummary(
  plan: WikipediaLookupPlan | string,
  fetchImpl: typeof fetch = fetch,
  externalSignal?: AbortSignal,
): Promise<WikipediaLookupResult> {
  const requests: Array<{ language: WikipediaLanguage; query: string }> = typeof plan === "string"
    ? [{ language: /\p{Script=Han}/u.test(plan) ? "zh" : "en", query: plan }]
    : [
      { language: plan.preferred_language, query: plan.preferred_language === "zh" ? plan.query_zh : plan.query_en },
      { language: plan.preferred_language === "zh" ? "en" : "zh", query: plan.preferred_language === "zh" ? plan.query_en : plan.query_zh },
    ];
  const attempts: WikipediaLookupAttempt[] = [];
  for (let index = 0; index < requests.length; index += 1) {
    const { language, query } = requests[index];
    const result = await lookupWikipediaPage(query, language, fetchImpl, externalSignal);
    attempts.push({
      language,
      query: result.query,
      outcome: result.found ? "found" : result.reason,
      cached: result.cached,
      ...(!result.found ? {
        http_status: result.http_status,
        retry_after_seconds: result.retry_after_seconds,
      } : {}),
    });
    // Changing languages cannot resolve transport errors or a shared rate limit.
    if (result.found || result.reason !== "not_found" || index === requests.length - 1) {
      return { ...result, attempts };
    }
  }
  throw new Error("Wikipedia lookup must include at least one language");
}
