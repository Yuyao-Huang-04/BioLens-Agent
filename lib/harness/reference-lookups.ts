import type { FunctionCall } from "@google/genai";
import { isINaturalistScientificName } from "../scientific-name";
import type { ReferenceGalleryInput } from "../reference-gallery";
import { isDomesticatedSpecies } from "../wikipedia";
import { findMatchingInLoopInaturalist, findMatchingInLoopWikipedia } from "./evidence";
import { resolveModelIdentity } from "./identity";
import { LookupWikipediaArgsSchema, SearchReferenceImagesArgsSchema, VerifyINaturalistArgsSchema } from "./tools";
import type { ToolContext } from "./types";

export type LookupHint = { scientific_name: string; common_name: string; category?: "plant" | "animal" | "insect" | "fungi"; key_visual_features?: string[]; evidence_reuse?: unknown };

/** Fill independent lookups before dispatch, never by waiting for another service's reply. */
export function planReferenceLookups(calls: FunctionCall[], ctx: ToolContext, hint?: LookupHint): { target?: ReferenceGalleryInput; calls: FunctionCall[] } {
  if (ctx.profile !== "identify") return { calls: [] };
  const verification = calls.flatMap(call => {
    const parsed = call.name === "verify_inaturalist" ? VerifyINaturalistArgsSchema.safeParse(call.args) : undefined;
    return parsed?.success ? [parsed.data] : [];
  }).at(-1);
  const wiki = calls.flatMap(call => {
    const parsed = call.name === "lookup_wikipedia" ? LookupWikipediaArgsSchema.safeParse(call.args) : undefined;
    return parsed?.success ? [parsed.data] : [];
  }).at(-1);
  // An English article title can look like a Latin genus (e.g. "Ragdoll").
  // Only an explicit scientific candidate may initiate iNaturalist verification.
  const science = hint?.scientific_name || verification?.query || "";
  const common = hint?.common_name || verification?.common_name || wiki?.query_zh || science;
  if (!science && !common) return { calls: [] };
  const english = verification?.reference_query_en || wiki?.query_en || science || common;
  const plan = { query_zh: common, query_en: english, preferred_language: /\p{Script=Han}/u.test(common) ? "zh" as const : "en" as const };
  const identityTarget = hint?.category ? { ...hint, category: hint.category } : undefined;
  const existingInat = findMatchingInLoopInaturalist(ctx.evidence, science, identityTarget);
  const identity = identityTarget ? resolveModelIdentity(identityTarget, ctx.evidence) : undefined;
  const existingWiki = findMatchingInLoopWikipedia(ctx.evidence, science, common, identityTarget);
  const queries = [...new Set([english, common, ...(isDomesticatedSpecies(science) && common !== science ? [] : [science])]
    .filter(query => query && !(isDomesticatedSpecies(query) && common !== science)))];
  const target: ReferenceGalleryInput = { scientificName: science, commonName: common, wikipedia: null, wikipediaPlan: plan,
    keyVisualFeatures: hint?.key_visual_features ?? verification?.key_visual_features, queries,
    inaturalist: existingInat?.result, verifiedQuery: existingInat?.query, reusedIdentityQuery: identity?.query };
  const planned: FunctionCall[] = [];
  if (!verification && isINaturalistScientificName(science) && !existingInat) planned.push({ name: "verify_inaturalist", args: {
    query: science, common_name: common, reference_query_en: english, ...(hint?.category ? { category_hint: hint.category } : {}), reason: "同轮核验当前候选学名。",
  } });
  if (!wiki && !existingWiki) planned.push({ name: "lookup_wikipedia", args: { ...plan, reason: "同轮获取介绍摘要，仅作正文参考，不作为图片来源。" } });
  if (!calls.some(call => call.name === "search_reference_images" && SearchReferenceImagesArgsSchema.safeParse(call.args).success)) planned.push({ name: "search_reference_images", args: {
    queries: queries.length ? queries.slice(0, 3) : [common], limit: 3, reason: "与文字查询并发安排 Commons 搜图和视觉审核，图片不足不重写正文。",
  } });
  return { target, calls: planned };
}
