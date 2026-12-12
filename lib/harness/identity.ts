import { z } from "zod";
import type { INaturalistVerifyResult } from "../inaturalist";
import { isINaturalistScientificName } from "../scientific-name";
import type { AgentEvidenceBag } from "./types";

export type IdentityTarget = {
  scientific_name: string;
  common_name: string;
  category: "plant" | "animal" | "insect" | "fungi";
  evidence_reuse?: unknown;
};

export const ModelIdentityReferenceSchema = z.object({
  query: z.string().trim().min(1).max(120),
  taxon_id: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
}).strict();

export type ModelIdentityEvidence = {
  scientificName: string;
  commonName: string;
  category: IdentityTarget["category"];
  query: string;
  taxonId: number;
  reason: string;
};

const normalize = (name: string) => name.trim().replace(/\s+/g, " ").replace(/×\s*/g, "×").toLowerCase();

/** A marker spelling variant is equivalent only in the context of a verified hybrid. */
export function isVerifiedHybridName(name: string, inat: INaturalistVerifyResult): boolean {
  if (!inat.verified || inat.rank !== "hybrid" || !inat.matched_name.includes("×") || !isINaturalistScientificName(name)) return false;
  const canonical = normalize(inat.matched_name);
  return normalize(name) === canonical || normalize(name) === canonical.replace(/×/g, "");
}

export function canonicalVerifiedHybridName(name: string, inat: INaturalistVerifyResult): string {
  return inat.verified && isVerifiedHybridName(name, inat) ? inat.matched_name : name;
}

function nameResolution(name: string): number {
  if (/['‘’"]/.test(name)) return 3;
  const words = name.replace(/×\s*/g, "").trim().split(/\s+/);
  if (/\b(?:subsp\.|ssp\.|var\.|f\.)/.test(name) || /^[a-z][a-z-]+$/.test(words[2] ?? "")) return 2;
  return words.length > 1 ? 1 : 0;
}

/** Accept the model's semantic decision, but only against a real, current lookup of the same scope. */
export function resolveModelIdentity(target: IdentityTarget, evidence: AgentEvidenceBag): ModelIdentityEvidence | undefined {
  const saved = evidence.identities?.findLast(entry => entry.category === target.category &&
    normalize(entry.scientificName) === normalize(target.scientific_name) && entry.commonName === target.common_name);
  const parsed = ModelIdentityReferenceSchema.safeParse(target.evidence_reuse ?? (saved ? {
    query: saved.query, taxon_id: saved.taxonId, reason: saved.reason,
  } : undefined));
  if (!parsed.success || !isINaturalistScientificName(target.scientific_name)) return undefined;
  const reference = evidence.inaturalist.findLast(entry => normalize(entry.query) === normalize(parsed.data.query));
  if (!reference?.result.verified || reference.result.taxon_id !== parsed.data.taxon_id ||
    !isINaturalistScientificName(reference.query) || (reference.categoryHint && reference.categoryHint !== target.category) ||
    nameResolution(target.scientific_name) > nameResolution(reference.query)) return undefined;
  // A shared genus is not evidence for a synonym. Keep spelling changes for the
  // same cultivar base, but require a DB-confirmed name or ID for a new taxon.
  const base = (name: string) => normalize(name).split(/['‘’"]/)[0].trim();
  const finalName = normalize(target.scientific_name);
  const latestTarget = evidence.inaturalist.findLast(entry => normalize(entry.query) === finalName);
  if (latestTarget && (!latestTarget.result.verified || latestTarget.result.taxon_id !== parsed.data.taxon_id)) return undefined;
  if (base(finalName) !== base(reference.query) && finalName !== normalize(reference.result.matched_name) &&
    !latestTarget) return undefined;
  const kingdom = reference.result.taxonomy?.kingdom ?? "";
  if ((/Plantae/i.test(kingdom) && target.category !== "plant") ||
    (/Fungi/i.test(kingdom) && target.category !== "fungi") ||
    (/Animalia/i.test(kingdom) && !["animal", "insect"].includes(target.category))) return undefined;
  return { scientificName: target.scientific_name, commonName: target.common_name, category: target.category,
    query: reference.query, taxonId: reference.result.taxon_id, reason: parsed.data.reason };
}
