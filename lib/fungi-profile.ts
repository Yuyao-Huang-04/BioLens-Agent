import type { INaturalistVerifyResult } from "./inaturalist";
import { verifiedConservationTag } from "./conservation-tags";
import { geographyLabel, geographyTag } from "./geography-tags";
import {
  buildPlantConservation,
  type NationalProtectionResult,
} from "./plant-conservation";
import {
  animalTagsToMarkdown,
  normalizeAnimalAppearance,
} from "./animal-tags";
import type {
  AgentIdentifyResponse,
  FungiProfile,
  PlantConservation,
  PlantSection,
  PlantTag,
} from "./schema";

import { cleanLatexNotation } from "./text-sanitize";

type FungiFacts = NonNullable<AgentIdentifyResponse["identification"]>;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) =>
  typeof value === "string" ? cleanLatexNotation(value).trim().replace(/^\s*#{1,6}\s*/gm, "") : "";
const inline = (value: unknown) => text(value).replace(/\s+/g, " ");

const EXCLUDED_TAG_LABEL =
  /学名|拉丁|保护|濒危|三有|IUCN|毒|安全|风险|可食|食用|食药|能否吃|吃法|药用|致幻|致死|危害/i;
const EXCLUDED_TAG_VALUE =
  /国家[一二12ⅠⅡ]级|三有动物|(?:极危|濒危|易危|近危)|\b(?:EX|EW|CR|EN|VU|NT|IUCN)\b|(?:可食用|不可食用|可食|忌食|慎食|剧毒|有毒|微毒|无毒|致幻|致死)/i;
const SAFETY_HEADING_PATTERN =
  /安全|风险|毒|警示|提醒|注意|采食|食用|误食|接触|防护|辨毒/;

export function buildFungiConservation(
  scientificName: string,
  national: NationalProtectionResult,
  inat: INaturalistVerifyResult,
  random: () => number = Math.random,
): PlantConservation {
  const assessment = buildPlantConservation(scientificName, national, inat, random);
  return {
    ...assessment,
    lookup_notes: assessment.lookup_notes?.map((note) =>
      note.replace("野生植物保护归属", "野生保护归属"),
    ),
  };
}

export {
  normalizeAnimalAppearance as normalizeFungiAppearance,
  animalTagsToMarkdown as fungiReportToMarkdown,
};

export function normalizeFungiTags(raw: unknown, facts: FungiFacts): PlantTag[] {
  const candidates: PlantTag[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, 40) : []) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const value = inline(row.value);
    const label = inline(row.label).replace(/[：:]$/, "");
    if (!label || !value || Array.from(label).length > 12 || EXCLUDED_TAG_LABEL.test(label)) {
      continue;
    }
    if (EXCLUDED_TAG_VALUE.test(value)) continue;
    const canonical = /^(原生地|原产地区|原产区域)$/.test(label)
      ? "原产地"
      : /^(俗名|俗称|别称)$/.test(label)
        ? "别名"
        : label;
    if (!candidates.some((tag) => tag.label === canonical)) {
      candidates.push({ label: canonical, value });
    }
  }

  const geo = facts.geography_tags ? geographyTag(facts.geography_tags) : undefined;
  const conservation = verifiedConservationTag(facts.verification.fungi_conservation);
  const tags: PlantTag[] = [
    ...(geo ? [geo] : []),
    ...(conservation ? [conservation] : []),
  ];

  const extras = candidates.filter(
    (tag) => tag.label !== "原产地" && !(facts.geography_tags && geographyLabel(tag.label)),
  );
  for (const [label, rawName] of [
    ["科名", facts.taxonomy.family],
    ["属名", facts.taxonomy.genus],
  ]) {
    const value = inline(rawName).replace(/\s*[（(].*$/, "");
    if (value && !/未知|未提供|待定/.test(value)) extras.push({ label, value });
  }
  facts.key_visual_features.slice(0, 3).forEach((feature, index) => {
    const cleaned = inline(feature);
    if (cleaned && !EXCLUDED_TAG_VALUE.test(cleaned)) {
      extras.push({ label: ["形态特点", "辨识特点", "外观特征"][index], value: cleaned });
    }
  });
  extras.push(
    { label: "资料状态", value: "待核实" },
    { label: "观察重点", value: "核对菌褶与菌柄基部" },
    { label: "鉴别建议", value: "排查近似毒菌" },
    { label: "辨识依据", value: "待补充" },
  );

  for (const extra of extras) {
    if (tags.length === 4) break;
    if (!tags.some((tag) => tag.label === extra.label)) tags.push(extra);
  }
  return tags;
}

export function normalizeFungiProfile(value: unknown, facts: FungiFacts): FungiProfile {
  const raw = record(value);
  const inputs = Array.isArray(raw.sections) ? raw.sections.slice(0, 3) : [];
  const riskParagraphs = (facts.risk_notes ?? "")
    .split(/\n\s*\n/)
    .map(inline)
    .filter(Boolean);
  const fallbackPoints = [
    facts.key_visual_features.map(inline).filter(Boolean),
    [inline(facts.habitat_and_care)].filter(Boolean),
    riskParagraphs.length > 0
      ? riskParagraphs
      : ["图像识别不能作为可食用或入药依据，野生真菌切勿凭照片采摘食用。"],
  ];
  const defaults = ["辨识要点", "生境与生态", "安全与采食提醒"] as const;

  const sections: PlantSection[] = defaults.map((defaultTitle, index) => {
    const section = record(inputs[index]);
    const paragraph = text(section.paragraph);
    const points = (Array.isArray(section.points) ? section.points : [])
      .map(inline)
      .map((point) => point.replace(/^(?:[-*•]|\d+[.)、])\s*/, ""))
      .filter(Boolean)
      .slice(0, 10);

    if (!points.length && paragraph) points.push(paragraph);
    if (!points.length) points.push(...fallbackPoints[index]);
    if (!points.length) points.push("相关细节待进一步核实。");

    const modelTitle = inline(section.title);
    let title: string = defaultTitle;
    if (index === 1 && modelTitle && modelTitle !== "辨识要点" && modelTitle !== "小趣闻") {
      title = Array.from(modelTitle).slice(0, 30).join("");
    } else if (
      index === 2 &&
      modelTitle &&
      modelTitle !== "辨识要点" &&
      modelTitle !== "小趣闻" &&
      SAFETY_HEADING_PATTERN.test(modelTitle)
    ) {
      title = Array.from(modelTitle).slice(0, 30).join("");
    }

    return {
      title,
      paragraph: points.length === 1 && points[0] === paragraph ? "" : paragraph,
      points,
    };
  });

  const last = sections[2];
  const existingLastContent = () => `${last.paragraph} ${last.points.join(" ")}`;

  const protection = facts.verification.fungi_conservation?.protection;
  if (protection && !existingLastContent().includes(protection.level)) {
    last.points.push(
      `该物种列入国家重点保护名录（${protection.level}），请勿采挖野生子实体；标签描述物种的野生保护归属，不能据此判断当前个体的来源。`,
    );
  }

  for (const note of riskParagraphs) {
    if (!existingLastContent().includes(note)) {
      const superseded = last.points.findIndex((point) => note.includes(point));
      if (superseded >= 0) last.points[superseded] = note;
      else last.points.push(note);
    }
  }

  return {
    sections,
    fun_fact: text(raw.fun_fact) || "暂未取得可核实的趣闻资料。",
  };
}
