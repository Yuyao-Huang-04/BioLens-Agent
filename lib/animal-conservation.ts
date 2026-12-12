import snapshot from "./data/animal-protection.json";
import { IUCN_CHINESE_LEVELS, selectConservationTag } from "./conservation-tags";
import type { INaturalistVerifyResult } from "./inaturalist";
import type { AnimalConservation } from "./schema";
import { isDomesticatedSpecies } from "./wikipedia";

/** Keep subspecies so a domestic form or different assessment cannot borrow a wild species' status. */
export function animalScientificName(value: string): string {
  const match = value.trim().match(/^([A-Z][a-z]+)\s+([a-z][a-z-]+)(?:\s+(?:(?:subsp\.|ssp\.)\s+)?([a-z][a-z-]+))?/);
  if (!match || ["sp", "spp", "cf", "aff"].includes(match[2])) return "";
  return match.slice(1).filter(Boolean).join(" ");
}

type AnimalProtection = NonNullable<AnimalConservation["protection"]>;
export type AnimalProtectionPrecheck = {
  scientificName: string;
  exact?: AnimalProtection;
  groups: Array<{ taxon: string; protection: AnimalProtection }>;
  sanyou?: AnimalProtection;
};

/** Read the local snapshot without waiting for iNaturalist ancestry or a global assessment. */
export function precheckAnimalProtection(scientificName: string): AnimalProtectionPrecheck {
  const name = animalScientificName(scientificName);
  const result: AnimalProtectionPrecheck = { scientificName: name, groups: [] };
  if (!name || isDomesticatedSpecies(name)) return result;
  const species = name.split(" ").slice(0, 2).join(" ");
  // Species-level listings include wild subspecies; domestic forms were excluded above.
  const exact = snapshot.national.find((row) => animalScientificName(row.name) === name)
    ?? snapshot.national.find((row) => animalScientificName(row.name) === species);
  const nationalProtection = (row: typeof snapshot.national[number]): AnimalProtection => ({
    level: row.level as "国家一级" | "国家二级",
    source_url: snapshot.sources.national.url, source_title: snapshot.sources.national.title,
    listed_name: row.name,
    scope_note: /仅限野外种群/.test(row.common_name) ? "仅限野外种群" : undefined,
  });
  if (exact) { result.exact = nationalProtection(exact); return result; }
  // Preserve snapshot precedence; only explicit 'all species' rows can use ancestry later.
  result.groups = snapshot.national.filter(row => /\bspp\./i.test(row.name)).map(row => ({
    taxon: row.name.split(/\s+/)[0].toLowerCase(), protection: nationalProtection(row),
  }));
  const sanyou = snapshot.sanyou.find((row) => row.name === name || row.name === species);
  if (sanyou) result.sanyou = {
    level: "三有动物", source_url: snapshot.sources.sanyou.url, source_title: snapshot.sources.sanyou.title,
    listed_name: sanyou.name, scope_note: sanyou.scope_note || undefined,
  };
  return result;
}

export function lookupAnimalProtection(scientificName: string, inat: INaturalistVerifyResult,
  initial?: AnimalProtectionPrecheck): AnimalConservation["protection"] {
  const name = animalScientificName(scientificName);
  const local = initial?.scientificName === name ? initial : precheckAnimalProtection(scientificName);
  const ancestors = inat.verified && animalScientificName(inat.matched_name) === name ? inat.taxon_names ?? [] : [];
  const genus = name.split(" ")[0].toLowerCase();
  const group = local.groups.find(row => row.taxon === genus || ancestors.some(ancestor => ancestor.toLowerCase() === row.taxon));
  return local.exact ?? group?.protection ?? local.sanyou;
}

export function buildAnimalConservation(scientificName: string, inat: INaturalistVerifyResult,
  random: () => number = Math.random, initial?: AnimalProtectionPrecheck): AnimalConservation {
  const name = animalScientificName(scientificName);
  const protection = lookupAnimalProtection(scientificName, inat, initial);
  const assessment: AnimalConservation = {
    scientific_name: name || scientificName, checked_at: new Date().toISOString(), snapshot_date: snapshot.retrieved_at,
    protection,
    lookup_notes: [protection
      ? `已核对政府公开名录快照（${snapshot.retrieved_at}），命中${protection.level}${protection.scope_note ? `，${protection.scope_note}` : ""}；物种名录归属不能证明本图个体的野生来源。`
      : `政府公开名录快照（${snapshot.retrieved_at}）未取得学名匹配；不以未命中断言不受保护，不使用地方保护名录。`],
  };
  const global = inat.verified ? inat.iucn_global : undefined;
  if (global && name && animalScientificName(global.taxon_name) === name && !isDomesticatedSpecies(name)) {
    const level = IUCN_CHINESE_LEVELS[global.category as keyof typeof IUCN_CHINESE_LEVELS];
    if (level) assessment.iucn = { category: global.category as keyof typeof IUCN_CHINESE_LEVELS, level,
      source_url: global.source_url, source_title: "国际自然保护联盟红色名录全球评估（经爱自然平台核对）" };
    else assessment.lookup_notes!.push("全球评估不在指定的六档内，不生成濒危标签。");
  } else assessment.lookup_notes!.push("未取得与本分类单元对应、来源明确的全球评级，不以地区或模型推测代替。");
  return selectConservationTag(assessment, random);
}
