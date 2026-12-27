import type { ReferenceImage } from "./schema";
import type { INaturalistVerifyResult } from "./inaturalist";
import { uniqueReferenceImages } from "./reference-images";
import { searchCommonsImages, type CommonsAttempt } from "./wikimedia-commons";
import { isDomesticatedSpecies, type WikipediaLookupPlan, type WikipediaLookupResult } from "./wikipedia";

export type ReferenceGalleryInput = {
  reusedIdentityQuery?: string;
  verifiedQuery?: string;
  scientificName: string;
  commonName: string;
  keyVisualFeatures?: string[];
  queries?: string[];
  inaturalist?: INaturalistVerifyResult;
  /** Legacy input only; upstream API photos are never selected for new galleries. */
  useINaturalistReference?: boolean;
  wikipedia: WikipediaLookupResult | null;
  wikipediaPlan?: WikipediaLookupPlan;
  preloadedCommons?: { images: ReferenceImage[]; attempts: CommonsAttempt[]; complete?: boolean } | null;
  signal?: AbortSignal;
};

export function referenceGallerySearchPlan(input: ReferenceGalleryInput) {
  const domesticated = isDomesticatedSpecies(input.scientificName) || Boolean(input.inaturalist?.verified && isDomesticatedSpecies(input.inaturalist.matched_name));
  const specific = domesticated && input.commonName.trim() && input.commonName !== input.scientificName;
  const candidates = [...(input.queries ?? []), input.wikipediaPlan?.query_en ?? "", input.commonName, input.scientificName]
    .filter(name => !specific || !isDomesticatedSpecies(name));
  const queries = [...new Set(candidates.map(query => query.trim().slice(0, 120)).filter(Boolean))].slice(0, 3);
  const category = (!specific && input.scientificName.trim()) || queries[0];
  const queryKey = JSON.stringify(queries.map(query => query.toLowerCase()));
  return { queries, category, limit: 3, excludeUrls: [] as string[], first: undefined as ReferenceImage | undefined,
    queryKey, key: `commons-only:${queryKey}` };
}

/** Candidate collection only. Identify responses additionally require visual review. */
export async function collectReferenceGallery(input: ReferenceGalleryInput, fetchImpl: typeof fetch = fetch) {
  const started = Date.now();
  const { queries, category } = referenceGallerySearchPlan(input);
  const commons = input.preloadedCommons ?? await searchCommonsImages(queries, 3, [], fetchImpl, input.signal, { category });
  const images = uniqueReferenceImages(commons.images.filter(image => image.source === "wikimedia_commons"));
  return { wikipedia: input.wikipedia, images, commons: { ...commons, images }, extraWikipediaDuration: 0,
    commonsDuration: input.preloadedCommons ? 0 : Date.now() - started };
}
