import snapshot from "./data/plant-protection.json";
import type { INaturalistVerifyResult } from "./inaturalist";
import type { PlantConservation } from "./schema";
import { IUCN_CHINESE_LEVELS, selectConservationTag } from "./conservation-tags";

const SOURCE_ORIGIN = "https://www.plantplus.cn";
type Protection = NonNullable<PlantConservation["protection"]>;
export type NationalProtectionResult = {
  status: "found" | "not_found" | "unavailable" | "insufficient_name";
  protection?: Protection;
};

type SnapshotEntry = {
  id: string;
  name: string;
  common_name: string;
  level: string;
  aliases?: string[];
};

function stripLatinDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Strip author/cultivar suffixes, preserving infra-specific ranks to avoid borrowing another variety's status. */
export function conservationScientificName(value: string): string {
  const words = stripLatinDiacritics(value.trim())
    .replace(/[‘’]/g, "'")
    .replace(/×\s*/g, "×")
    .split(/\s+/);
  if (!/^×?[A-Z][a-z]+$/.test(words[0] ?? "") || !/^×?[a-z][a-z-]+$/.test(words[1] ?? "")) return "";
  const base = words.slice(0, 2);
  if (/^(?:subsp\.|ssp\.|var\.|f\.)$/.test(words[2] ?? "") && /^[a-z][a-z-]+$/.test(words[3] ?? "")) {
    base.push(words[2] === "ssp." ? "subsp." : words[2], words[3]);
  }
  return base.join(" ");
}

function buildProtectionIndex(entries: readonly SnapshotEntry[]): Map<string, Protection> {
  const index = new Map<string, Protection>();
  const toProtection = (entry: SnapshotEntry): Protection | undefined => {
    if (entry.level !== "国家一级" && entry.level !== "国家二级") return undefined;
    const source_url = /^\d+$/.test(entry.id)
      ? `${SOURCE_ORIGIN}/bhzw/info/${entry.id}`
      : `${SOURCE_ORIGIN}/bhzw/splist?key=${encodeURIComponent(entry.name)}`;
    return {
      level: entry.level,
      source_url,
      source_title: snapshot.source.title,
    };
  };

  // Pass 1: primary listed names take precedence over synonym aliases
  for (const entry of entries) {
    const protection = toProtection(entry);
    const key = conservationScientificName(entry.name).toLowerCase();
    if (!protection || !key) continue;
    const existing = index.get(key);
    if (!existing || (existing.level !== "国家一级" && protection.level === "国家一级")) {
      index.set(key, protection);
    }
  }

  // Pass 2: accepted names / taxonomic aliases without overriding primary hits of equal or higher level
  for (const entry of entries) {
    const protection = toProtection(entry);
    if (!protection || !entry.aliases?.length) continue;
    for (const alias of entry.aliases) {
      const key = conservationScientificName(alias).toLowerCase();
      if (!key) continue;
      const existing = index.get(key);
      if (!existing || (existing.level !== "国家一级" && protection.level === "国家一级")) {
        index.set(key, protection);
      }
    }
  }

  return index;
}

const PLANT_PROTECTION_INDEX = buildProtectionIndex(snapshot.entries as SnapshotEntry[]);

/** Local O(1) lookup against the 2021 national protected wild plant (+ listed fungi) snapshot. */
export function lookupNationalProtection(scientificName: string): NationalProtectionResult {
  const name = conservationScientificName(scientificName);
  if (!name) return { status: "insufficient_name" };
  const protection = PLANT_PROTECTION_INDEX.get(name.toLowerCase());
  return protection ? { status: "found", protection } : { status: "not_found" };
}

export function buildPlantConservation(
  scientificName: string,
  national: NationalProtectionResult,
  inat: INaturalistVerifyResult,
  random: () => number = Math.random,
): PlantConservation {
  const name = conservationScientificName(scientificName);
  const assessment: PlantConservation = {
    scientific_name: name || scientificName,
    checked_at: new Date().toISOString(),
    snapshot_date: snapshot.retrieved_at,
    protection: national.status === "found" ? national.protection : undefined,
    lookup_notes: [
      national.status === "found" && national.protection
        ? `已核对国家重点保护野生植物名录本地快照（${snapshot.retrieved_at}），命中${national.protection.level}；等级描述该物种的野生植物保护归属。`
        : national.status === "unavailable"
          ? "国家保护名录查询暂不可用，未据此断言不受保护。"
          : national.status === "insufficient_name"
            ? "学名未明确到可核对的物种，未推断国家保护级别。"
            : `国家重点保护野生植物名录本地快照（${snapshot.retrieved_at}）未取得学名匹配；不以未命中断言不受保护，不使用地方保护名录。`,
    ],
  };
  const global = inat.verified ? inat.iucn_global : undefined;
  if (global && name && conservationScientificName(global.taxon_name).toLowerCase() === name.toLowerCase()) {
    const level = IUCN_CHINESE_LEVELS[global.category as keyof typeof IUCN_CHINESE_LEVELS];
    if (level) {
      assessment.iucn = {
        category: global.category as keyof typeof IUCN_CHINESE_LEVELS,
        level,
        source_url: global.source_url,
        source_title: "国际自然保护联盟红色名录全球评估（经爱自然平台核对）",
      };
    } else {
      assessment.lookup_notes!.push("全球评估不在指定的六档范围内，不生成濒危标签。");
    }
  } else {
    assessment.lookup_notes!.push("未取得与本物种对应、来源明确的全球评级，不以地区或模型推测代替。");
  }
  return selectConservationTag(assessment, random);
}
