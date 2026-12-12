import type { INaturalistVerifyResult } from "../inaturalist";
import { animalScientificName } from "../animal-conservation";
import { conservationScientificName } from "../plant-conservation";
import { isINaturalistScientificName } from "../scientific-name";
import { isVerifiedHybridName, resolveModelIdentity, type IdentityTarget } from "./identity";
import type { AgentEvidenceBag, InLoopConservationEvidence, InLoopInaturalistEvidence, InLoopWikipediaEvidence } from "./types";

export function findMatchingInLoopWikipedia(evidence: AgentEvidenceBag, scientificName: string, commonName: string,
  identityTarget?: IdentityTarget): InLoopWikipediaEvidence | undefined {
  const inat = findMatchingInLoopInaturalist(evidence, scientificName, identityTarget);
  const identity = identityTarget ? resolveModelIdentity(identityTarget, evidence) : undefined;
  const names = [scientificName, commonName, inat?.query, inat?.result.verified ? inat.result.matched_name : "", identity?.query].map(normalizeEvidenceQuery).filter(Boolean);
  return evidence.wikipedia.findLast(entry => [entry.plan.query_zh, entry.plan.query_en].some(query => names.includes(normalizeEvidenceQuery(query))));
}

export function normalizeEvidenceQuery(value?: string): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** Use the owning protection lookup's name rules, preserving subspecies/variety scope. */
export function conservationNamesMatch(a: string, b: string, category: "plant" | "animal" | "insect" | "fungi"): boolean {
  if (normalizeEvidenceQuery(a) === normalizeEvidenceQuery(b)) return true;
  const normalizeName = category === "plant" || category === "fungi" ? conservationScientificName : animalScientificName;
  const left = normalizeName(a), right = normalizeName(b);
  return Boolean(left && right && normalizeEvidenceQuery(left) === normalizeEvidenceQuery(right));
}

export function hasConservationFailure(evidence: AgentEvidenceBag, name: string, category: "plant" | "animal" | "insect" | "fungi", inat?: INaturalistVerifyResult, identityTarget?: IdentityTarget): boolean {
  const identity = identityTarget ? resolveModelIdentity(identityTarget, evidence) : undefined;
  return Boolean(evidence.conservationFailures?.some(entry => entry.category === category && (conservationNamesMatch(entry.scientificName, name, category) ||
    (inat && isVerifiedHybridName(entry.scientificName, inat) && isVerifiedHybridName(name, inat)) ||
    (identity && inat?.verified && identity.taxonId === inat.taxon_id && conservationNamesMatch(entry.scientificName, identity.query, category)))));
}

/** A failed lookup is still evidence the model must see; it must not trigger endless retries. */
export function findMatchingInLoopInaturalist(
  evidence: AgentEvidenceBag,
  sciName: string,
  identityTarget?: IdentityTarget,
): InLoopInaturalistEvidence | undefined {
  if (!isINaturalistScientificName(sciName)) return undefined;
  // A reused common name must not hide a changed scientific candidate on the final turn.
  const target = normalizeEvidenceQuery(sciName);
  const identity = identityTarget ? resolveModelIdentity(identityTarget, evidence) : undefined;
  return evidence.inaturalist.findLast((entry) =>
    isINaturalistScientificName(entry.query) && (
      target === normalizeEvidenceQuery(entry.query) ||
      (entry.result.verified && target === normalizeEvidenceQuery(entry.result.matched_name)) ||
      (isVerifiedHybridName(sciName, entry.result) && isVerifiedHybridName(entry.query, entry.result)) ||
      (identity && entry.result.verified && entry.result.taxon_id === identity.taxonId && entry.query === identity.query)),
  );
}

export function findReusableInLoopConservation(
  evidence: AgentEvidenceBag,
  sciName: string,
  category: "plant" | "animal" | "insect" | "fungi",
  finalInat: INaturalistVerifyResult,
  identityTarget?: IdentityTarget,
): InLoopConservationEvidence | undefined {
  const target = normalizeEvidenceQuery(sciName);
  if (!target) return undefined;
  const finalIucnCat = finalInat.verified ? finalInat.iucn_global?.category : undefined;
  const identity = identityTarget ? resolveModelIdentity(identityTarget, evidence) : undefined;
  const namesMatch = (entry: InLoopConservationEvidence) => {
    if (conservationNamesMatch(entry.scientificName, sciName, category)) return true;
    if (!finalInat.verified || entry.inatTaxonId !== finalInat.taxon_id) return false;
    // The assessment itself must use the verified hybrid name, never a non-hybrid listing.
    if (isVerifiedHybridName(sciName, finalInat)) return conservationNamesMatch(entry.scientificName, finalInat.matched_name, category);
    return identity?.taxonId === finalInat.taxon_id && (conservationNamesMatch(entry.scientificName, identity.query, category) ||
      conservationNamesMatch(entry.scientificName, finalInat.matched_name, category));
  };
  return evidence.conservation.findLast((entry) =>
    entry.category === category && namesMatch(entry) &&
    (!finalInat.verified || !entry.inatTaxonId || entry.inatTaxonId === finalInat.taxon_id) &&
    (!finalInat.verified || entry.usedVerifiedInat) &&
    // A parallel lookup performed before iNaturalist completed may lack its global assessment.
    (!finalIucnCat || entry.inatGlobalIucnCategory === finalIucnCat),
  );
}
