import type { FunctionCall } from "@google/genai";
import { conservationNamesMatch, findReusableInLoopConservation, hasConservationFailure, normalizeEvidenceQuery as normalize } from "./evidence";
import { animalScientificName } from "../animal-conservation";
import { conservationScientificName } from "../plant-conservation";
import { LookupConservationArgsSchema, ReadSkillArgsSchema, VerifyINaturalistArgsSchema } from "./tools";
import type { ToolContext } from "./types";
import { canonicalVerifiedHybridName } from "./identity";

const CATEGORIES = ["plant", "animal", "insect", "fungi"] as const;
type Category = typeof CATEGORIES[number];

/** Complete the same evidence round before the model can start writing a report. */
export function planConservationCompanions(calls: FunctionCall[], ctx: ToolContext, phase: "before" | "after" = "after"): FunctionCall[] {
  if (ctx.profile !== "identify") return [];
  const requestedSkills = new Set(phase === "before" ? calls.flatMap(call => {
    if (call.name !== "read_skill") return [];
    const args = ReadSkillArgsSchema.safeParse(call.args);
    return args.success && ctx.catalog.some(skill => skill.id === args.data.skill_id) ? [args.data.skill_id] : [];
  }) : []);
  const loadedCategories = CATEGORIES.filter(category => ctx.loadedSkills.has(category) || requestedSkills.has(category));
  const planned = new Set<string>();
  const companions: FunctionCall[] = [];
  const verificationCalls = calls.filter(call => call.name === "verify_inaturalist");
  // A Skill read in a later round may finally resolve the category of an earlier lookup.
  if (!verificationCalls.length && calls.some(call => call.name === "read_skill")) {
    const latest = ctx.evidence.inaturalist.at(-1);
    if (latest) verificationCalls.push({ name: "verify_inaturalist", args: {
      query: latest.query, ...(latest.categoryHint ? { category_hint: latest.categoryHint } : {}), reason: "复查此前查询的保护核对是否齐备。",
    } });
  }

  for (const call of verificationCalls) {
    if (call.name !== "verify_inaturalist") continue;
    const parsed = VerifyINaturalistArgsSchema.safeParse(call.args);
    if (!parsed.success) continue;
    const { query, category_hint: hint } = parsed.data;
    const category = hint && CATEGORIES.includes(hint as Category) ? hint as Category
      : !hint && loadedCategories.length === 1 ? loadedCategories[0] : undefined;
    if (!category) continue;
    const inat = ctx.evidence.inaturalist.findLast(entry => normalize(entry.query) === normalize(query));
    if (!inat && phase === "after") continue; // Refused/invalid calls did not actually perform a lookup.
    const normalizeName = category === "plant" || category === "fungi" ? conservationScientificName : animalScientificName;
    // The tool schema already requires a Latin taxon name. Even a failed genus lookup
    // can yield an honest insufficient-resolution protection result before drafting.
    const scientificName = inat ? canonicalVerifiedHybridName(query, inat.result) : query;

    const key = `${normalize(normalizeName(scientificName) || scientificName)}:${category}`;
    if (planned.has(key)) continue;
    // Inspect actual evidence after the batch: an explicit protection request may have
    // finished before classification evidence was available and still lack its global rating.
    if (phase === "before" && calls.some(candidate => {
      if (candidate.name !== "lookup_conservation") return false;
      const args = LookupConservationArgsSchema.safeParse(candidate.args);
      return args.success && args.data.category === category && conservationNamesMatch(args.data.scientific_name, scientificName, category);
    })) continue;
    if (hasConservationFailure(ctx.evidence, scientificName, category, inat?.result) || (inat && findReusableInLoopConservation(ctx.evidence, scientificName, category, inat.result))) continue;
    const valid = LookupConservationArgsSchema.safeParse({ scientific_name: scientificName, category, reason: "提前核对保护状态。" });
    if (!valid.success) continue;
    planned.add(key);
    companions.push({ name: "lookup_conservation", args: {
      scientific_name: scientificName, category,
      reason: "国家保护名录初查与本轮 iNaturalist 并行，两边返回后合并分类链和全球评级，让模型在首次生成正文前取得完整证据。",
    } });
  }
  return companions;
}
