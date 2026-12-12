import { toSimplifiedChinese } from "./zh-simplify";
import { isINaturalistScientificName } from "./scientific-name";
import { TAXONOMY_RANKS, type ReferenceImage, type Taxonomy, type TaxonomyRank } from "./schema";

const INAT_BASE_URL = "https://api.inaturalist.org/v1";
const TIMEOUT_MS = 3500;
const MAX_CACHE_ENTRIES = 200;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export type INaturalistVerifyResult =
  | {
      verified: true;
      cached: boolean;
      taxon_id: number;
      matched_name: string;
      rank?: string;
      taxonomy?: Taxonomy;
      preferred_common_name?: string;
      reference_image_url?: string;
      reference_image?: ReferenceImage;
      wikipedia_url?: string;
      wikipedia_summary?: string;
      conservation_status?: string;
      iucn_global?: { category: string; source_url: string; taxon_name: string };
      taxon_names?: string[];
      threatened?: boolean;
      local_observations_count?: number;
    }
  | {
      verified: false;
      reason: "timeout_or_error" | "not_found" | "empty_name" | "invalid_scientific_name";
    };

type CacheEntry = {
  expiresAt: number;
  value: INaturalistVerifyResult;
};

const globalForInat = globalThis as typeof globalThis & {
  __bioLensInatCache?: Map<string, CacheEntry>;
};

function getCacheMap(): Map<string, CacheEntry> {
  if (!globalForInat.__bioLensInatCache) {
    globalForInat.__bioLensInatCache = new Map<string, CacheEntry>();
  }
  return globalForInat.__bioLensInatCache;
}

export function clearINaturalistCache(): void {
  getCacheMap().clear();
}

function buildCacheKey(
  scientificName: string,
  coords?: { lat?: number; lng?: number },
): string {
  const nameKey = scientificName.trim().toLowerCase();
  const latKey =
    typeof coords?.lat === "number" && Number.isFinite(coords.lat)
      ? coords.lat.toFixed(1)
      : "none";
  const lngKey =
    typeof coords?.lng === "number" && Number.isFinite(coords.lng)
      ? coords.lng.toFixed(1)
      : "none";
  return `${nameKey}|${latKey}|${lngKey}`;
}

function getCached(key: string): INaturalistVerifyResult | null {
  const cache = getCacheMap();
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key: string, value: INaturalistVerifyResult): void {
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

function createTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(new Error("Timeout")), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function fetchJsonWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number = TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const { signal, cleanup } = createTimedSignal(timeoutMs, externalSignal);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "BioLensAgent/1.0 (+https://github.com/biolens-agent)",
      },
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    cleanup();
  }
}

type RawTaxon = {
  id?: number;
  name?: string;
  rank?: string;
  ancestors?: RawTaxon[];
  preferred_common_name?: string;
  wikipedia_url?: string;
  wikipedia_summary?: string | null;
  threatened?: boolean;
  default_photo?: {
    id?: number;
    medium_url?: string;
    url?: string;
    square_url?: string;
    attribution?: string;
    attribution_name?: string;
    license_code?: string;
    license_url?: string;
    native_page_url?: string;
  } | null;
  conservation_status?: {
    status?: string;
    status_name?: string;
    authority?: string;
    taxon_name?: string;
    url?: string;
    place?: unknown;
    place_id?: number | null;
    updated_at?: string;
  } | null;
  conservation_statuses?: NonNullable<RawTaxon["conservation_status"]>[];
};

/** Only an explicitly global IUCN assessment counts for conservation tags. */
export function extractGlobalIucnStatus(taxon: RawTaxon): {
  category: string; source_url: string; taxon_name: string;
} | undefined {
  const candidates = [...(taxon.conservation_statuses ?? []), ...(taxon.conservation_status ? [taxon.conservation_status] : [])]
    .filter((status) => status && /\bIUCN\b/i.test(status.authority ?? "") &&
      Object.hasOwn(status, "place") && status.place === null && !status.place_id)
    .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  for (const status of candidates) {
    const category = status.status?.trim().toUpperCase();
    const source = webUrl(status.url);
    if (!category || !/^(EX|EW|CR|EN|VU|NT|LC|DD|NE)$/.test(category) || !source) continue;
    if (!/(^|\.)iucnredlist\.org$/i.test(new URL(source).hostname)) continue;
    return { category, source_url: source, taxon_name: status.taxon_name || taxon.name || "" };
  }
  return undefined;
}

function webUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const IUCN_LABELS: Record<string, string> = {
  EX: "EX 灭绝 (IUCN)",
  EW: "EW 野外灭绝 (IUCN)",
  CR: "CR 极危 (IUCN)",
  EN: "EN 濒危 (IUCN)",
  VU: "VU 易危 (IUCN)",
  NT: "NT 近危 (IUCN)",
  LC: "LC 无危 (IUCN)",
};

function formatConservationStatus(
  raw?: RawTaxon["conservation_status"],
): string | undefined {
  if (!raw) return undefined;
  const code = raw.status?.trim().toUpperCase();
  if (code && IUCN_LABELS[code]) {
    return IUCN_LABELS[code];
  }
  const name = raw.status_name?.trim() || code;
  if (!name) return undefined;
  return raw.authority ? `${name} (${raw.authority})` : name;
}

/** Keep exact ranks, with hybrids stored separately rather than presented as an ordinary species. */
export function extractINaturalistTaxonomy(taxon: RawTaxon): Taxonomy | undefined {
  if (!Array.isArray(taxon.ancestors) || taxon.ancestors.length === 0) return undefined;
  const fields: Partial<Record<TaxonomyRank, string>> = {};
  let hybrid: string | undefined;
  for (const node of [...taxon.ancestors, taxon]) {
    if (!node || typeof node !== "object") continue;
    if ((!TAXONOMY_RANKS.some(rank => rank === node.rank) && node.rank !== "hybrid") || typeof node.name !== "string" || !node.name.trim()) continue;
    const scientificName = node.name.trim();
    const commonName = typeof node.preferred_common_name === "string"
      ? toSimplifiedChinese(node.preferred_common_name.trim()) : "";
    const value = commonName && commonName !== scientificName
      ? `${commonName} (${scientificName})` : scientificName;
    if (node.rank === "hybrid") hybrid = value; else fields[node.rank as TaxonomyRank] = value;
  }
  if (Object.keys(fields).length === 0 && !hybrid) return undefined;
  return {
    ...fields,
    ...(hybrid ? { hybrid } : {}),
    family: fields.family ?? "未提供",
    genus: fields.genus ?? "未提供",
    source: "inaturalist",
  };
}

function pickBestTaxon(results: RawTaxon[], queryName: string): RawTaxon | null {
  if (!results.length) return null;
  const normalized = queryName.trim().toLowerCase();
  const exact = results.find(
    (item) => typeof item.name === "string" && item.name.trim().toLowerCase() === normalized,
  );
  return exact ?? results[0] ?? null;
}

/**
 * Query iNaturalist by scientific name (or common name when unavailable), with a 3500ms timeout
 * and a 1-hour in-memory Map cache. Never throws; degrades cleanly on error/timeout.
 */
export async function verifyWithINaturalist(
  taxonName: string,
  coords?: { lat?: number; lng?: number },
  fetchImpl: typeof fetch = fetch,
  requestTimeoutMs: number = TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<INaturalistVerifyResult> {
  const cleanedName = taxonName.trim();
  if (!cleanedName) {
    return { verified: false, reason: "empty_name" };
  }
  if (!isINaturalistScientificName(cleanedName)) {
    return { verified: false, reason: "invalid_scientific_name" };
  }

  if (externalSignal?.aborted) {
    return { verified: false, reason: "timeout_or_error" };
  }

  const cacheKey = buildCacheKey(cleanedName, coords);
  const cached = getCached(cacheKey);
  if (cached) {
    return cached.verified ? { ...cached, cached: true } : cached;
  }

  try {
    const taxaUrl = `${INAT_BASE_URL}/taxa?q=${encodeURIComponent(cleanedName)}&per_page=3&locale=zh-CN`;
    const taxaJson = (await fetchJsonWithTimeout(
      taxaUrl,
      fetchImpl,
      requestTimeoutMs,
      externalSignal,
    )) as {
      results?: RawTaxon[];
    };

    const candidates = Array.isArray(taxaJson?.results) ? taxaJson.results : [];
    const matched = pickBestTaxon(candidates, cleanedName);

    if (!matched || typeof matched.id !== "number") {
      const notFound: INaturalistVerifyResult = {
        verified: false,
        reason: "not_found",
      };
      setCached(cacheKey, notFound);
      return notFound;
    }

    const taxonId = matched.id;
    const hasCoords =
      typeof coords?.lat === "number" &&
      Number.isFinite(coords.lat) &&
      typeof coords?.lng === "number" &&
      Number.isFinite(coords.lng);

    const needsDetail = !Object.hasOwn(matched, "wikipedia_summary") || !matched.conservation_status || !matched.wikipedia_url ||
      !Array.isArray(matched.conservation_statuses) ||
      !Array.isArray(matched.ancestors) || matched.ancestors.length === 0;

    const obsPromise = hasCoords
      ? fetchJsonWithTimeout(
          `${INAT_BASE_URL}/observations?taxon_id=${taxonId}&lat=${coords!.lat}&lng=${coords!.lng}&radius=100&per_page=0`,
          fetchImpl,
          requestTimeoutMs,
          externalSignal,
        )
      : Promise.resolve(null);

    const detailPromise = needsDetail
      ? fetchJsonWithTimeout(
          `${INAT_BASE_URL}/taxa/${taxonId}?locale=zh-CN`,
          fetchImpl,
          requestTimeoutMs,
          externalSignal,
        )
      : Promise.resolve(null);

    const [obsOutcome, detailOutcome] = await Promise.allSettled([
      obsPromise,
      detailPromise,
    ]);

    let enrichedTaxon: RawTaxon = matched;
    if (detailOutcome.status === "fulfilled" && detailOutcome.value) {
      const detailJson = detailOutcome.value as { results?: RawTaxon[] };
      if (Array.isArray(detailJson.results) && detailJson.results[0]) {
        enrichedTaxon = {
          ...matched,
          ...detailJson.results[0],
          default_photo:
            matched.default_photo ?? detailJson.results[0].default_photo,
        };
      }
    }

    let localObservationsCount: number | undefined;
    if (obsOutcome.status === "fulfilled" && obsOutcome.value) {
      const obsJson = obsOutcome.value as { total_results?: unknown };
      if (
        typeof obsJson.total_results === "number" &&
        Number.isFinite(obsJson.total_results)
      ) {
        localObservationsCount = obsJson.total_results;
      }
    }

    const defaultPhoto = enrichedTaxon.default_photo;
    const referenceImageUrl = webUrl(defaultPhoto?.medium_url) ||
      webUrl(defaultPhoto?.url) || webUrl(defaultPhoto?.square_url);

    const rawCommon = enrichedTaxon.preferred_common_name?.trim();
    const validWikiUrl = webUrl(enrichedTaxon.wikipedia_url?.trim());

    const result: INaturalistVerifyResult = {
      verified: true,
      cached: false,
      taxon_id: taxonId,
      matched_name: enrichedTaxon.name?.trim() || cleanedName,
      rank: enrichedTaxon.rank,
      taxonomy: extractINaturalistTaxonomy(enrichedTaxon),
      preferred_common_name: rawCommon
        ? toSimplifiedChinese(rawCommon)
        : undefined,
      reference_image_url: referenceImageUrl || undefined,
      reference_image: referenceImageUrl ? {
        url: referenceImageUrl,
        title: rawCommon ? toSimplifiedChinese(rawCommon) : enrichedTaxon.name?.trim() || cleanedName,
        source: "inaturalist",
        page_url: webUrl(defaultPhoto?.native_page_url) ??
          (typeof defaultPhoto?.id === "number" ? `https://www.inaturalist.org/photos/${defaultPhoto.id}`
            : `https://www.inaturalist.org/taxa/${taxonId}`),
        author: defaultPhoto?.attribution?.trim() || defaultPhoto?.attribution_name?.trim() || undefined,
        license: defaultPhoto?.license_code?.trim() || undefined,
        license_url: webUrl(defaultPhoto?.license_url),
      } : undefined,
      wikipedia_url: validWikiUrl
        ? validWikiUrl.replace(
            /^(https?:\/\/zh\.wikipedia\.org)\/wiki\//i,
            "$1/zh-cn/",
          )
        : undefined,
      wikipedia_summary: typeof enrichedTaxon.wikipedia_summary === "string"
        ? toSimplifiedChinese(enrichedTaxon.wikipedia_summary.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 1600) || undefined
        : undefined,
      conservation_status: formatConservationStatus(
        enrichedTaxon.conservation_status,
      ),
      iucn_global: extractGlobalIucnStatus(enrichedTaxon),
      taxon_names: [...(enrichedTaxon.ancestors ?? []), enrichedTaxon].map((taxon) => taxon.name?.trim()).filter((name): name is string => Boolean(name)),
      threatened: Boolean(enrichedTaxon.threatened),
      local_observations_count: localObservationsCount,
    };

    setCached(cacheKey, result);
    return result;
  } catch {
    // Do not cache transient timeouts/network errors so retries can recover
    return {
      verified: false,
      reason: "timeout_or_error",
    };
  }
}
