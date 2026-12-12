import type { FunctionCall } from "@google/genai";
import { z } from "zod";
import { extractOutermostJsonObject } from "../safe-json";
import { isINaturalistScientificName } from "../scientific-name";
import { findMatchingInLoopInaturalist, findMatchingInLoopWikipedia, findReusableInLoopConservation, hasConservationFailure, normalizeEvidenceQuery } from "./evidence";
import { LookupConservationArgsSchema, LookupWikipediaArgsSchema, VerifyINaturalistArgsSchema } from "./tools";
import type { ToolContext } from "./types";
import { resolveModelIdentity } from "./identity";

const TargetSchema = z.object({
  status: z.literal("identified"),
  identification: z.object({
    category: z.enum(["plant", "animal", "insect", "fungi"]),
    common_name: z.string().trim().default(""),
    scientific_name: z.string().trim().default(""),
    confidence: z.number().min(0.75).max(1),
    evidence_reuse: z.unknown().optional(),
    key_visual_features: z.array(z.string()).optional(),
  }),
});

export type IdentifyFinalizationPlan = {
  target: z.infer<typeof TargetSchema>["identification"];
  calls: FunctionCall[];
};

/** Inspect a draft without normalizing its report or inventing a candidate from free-form prose. */
export function planIdentifyFinalization(answer: string, ctx: ToolContext, attemptedChecks: ReadonlySet<string> = new Set()): IdentifyFinalizationPlan | null {
  const json = extractOutermostJsonObject(answer);
  if (!json) return null;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  const parsed = TargetSchema.safeParse(value);
  if (!parsed.success) return null;
  const target = parsed.data.identification;
  const query = target.scientific_name;
  if (!query && !target.common_name) return null;

  // Read the applicable domain instructions before using a premature draft to trigger lookups.
  if (!ctx.loadedSkills.has(target.category) && ctx.catalog.some((skill) => skill.id === target.category)) {
    const call: FunctionCall = { name: "read_skill", args: {
      skill_id: target.category,
      reason: "最终报告尚未读取当前类群规范，先补齐领域规范再复核候选与报告。",
    } };
    if (!attemptedChecks.has(finalizationCheckKey(call))) return { target, calls: [call] };
  }

  const calls: FunctionCall[] = [];
  if (isINaturalistScientificName(query)) {
    const inat = findMatchingInLoopInaturalist(ctx.evidence, target.scientific_name, target);
    if (!inat) {
      const args = VerifyINaturalistArgsSchema.safeParse({
        query, category_hint: target.category,
        reason: "定稿前核对当前候选的分类与物种级证据，将查询结果送回模型再生成最终报告。",
      });
      if (args.success) calls.push({ name: "verify_inaturalist", args: args.data });
    }
    if (target.scientific_name && !hasConservationFailure(ctx.evidence, target.scientific_name, target.category, inat?.result, target) &&
      (!inat || !findReusableInLoopConservation(ctx.evidence, target.scientific_name, target.category, inat.result, target))) {
      const args = LookupConservationArgsSchema.safeParse({
        scientific_name: target.scientific_name, category: target.category,
        reason: "定稿前补齐当前候选的名录与全球评级证据，避免正文先于保护核验完成。",
      });
      if (args.success) calls.push({ name: "lookup_conservation", args: args.data });
    }
  }
  if (!findMatchingInLoopWikipedia(ctx.evidence, target.scientific_name, target.common_name, target)) {
    const args = LookupWikipediaArgsSchema.safeParse({ preferred_language: /\p{Script=Han}/u.test(target.common_name) ? "zh" : "en",
      query_zh: target.common_name || query, query_en: query || target.common_name,
      reason: "正文定稿前取得当前对象的百科参考摘要；查询失败可保守收尾，不等待图片。" });
    if (args.success) calls.push({ name: "lookup_wikipedia", args: args.data });
  }
  return { target, calls };
}

/** Persist only validated references so deterministic reconciliation can reuse the same decision. */
export function recordIdentifyIdentity(answer: string, ctx: ToolContext): ReturnType<typeof resolveModelIdentity> {
  const json = extractOutermostJsonObject(answer);
  if (!json) return undefined;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return undefined; }
  const parsed = TargetSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const identity = resolveModelIdentity(parsed.data.identification, ctx.evidence);
  if (identity) {
    const identities = ctx.evidence.identities ??= [];
    const index = identities.findIndex(entry => entry.scientificName === identity.scientificName && entry.commonName === identity.commonName && entry.category === identity.category);
    if (index >= 0) identities[index] = identity; else identities.push(identity);
  }
  return identity;
}

/** Reasons and call IDs do not change which finalization requirement is being attempted. */
export function finalizationCheckKey(call: FunctionCall): string {
  const args = call.args ?? {};
  return `${call.name}:${normalizeEvidenceQuery(String(args.query ?? args.scientific_name ?? args.skill_id ?? args.query_zh ?? (Array.isArray(args.queries) ? args.queries.join("|") : "")))}:${args.category ?? args.category_hint ?? ""}`;
}
