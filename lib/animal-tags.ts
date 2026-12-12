import type { AgentIdentifyResponse, AnimalProfile, PlantTag } from "./schema";
import { verifiedConservationTag } from "./conservation-tags";
import { animalProfileToMarkdown } from "./animal-profile";
import { geographyTag, geographyLabel } from "./geography-tags";
import { cleanLatexNotation } from "./text-sanitize";

type AnimalFacts = NonNullable<AgentIdentifyResponse["identification"]>;
const inline = (value: unknown) => typeof value === "string" ? cleanLatexNotation(value).replace(/\s+/g, " ").trim() : "";

export function normalizeAnimalAppearance(value: unknown, facts: AnimalFacts): string {
  const description = inline(value).replace(/^#{1,6}\s*/, "").replace(/\*\*/g, "")
    || facts.key_visual_features.map(inline).filter(Boolean).slice(0, 2).join("——")
    || "外观细节尚待补充——请结合清晰照片进一步观察。";
  const parts = description.split(/—+|--+|–/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) return `${parts[0].replace(/[，。；,;]+$/, "")}——${parts.slice(1).join("，")}`;
  const split = description.search(/[，；。]/);
  if (split > 0 && split < description.length - 1) {
    return `${description.slice(0, split)}——${description.slice(split + 1).trim()}`;
  }
  return `${description.replace(/[，。；,;]+$/, "")}——细部形态见下文。`;
}

export function normalizeAnimalTags(raw: unknown, facts: AnimalFacts): PlantTag[] {
  const candidates: PlantTag[] = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, 40) : []) {
    if (!item || typeof item !== "object") continue;
    const value = inline(item.value);
    const label = inline(item.label).replace(/[：:]$/, "");
    const excluded = facts.category === "insect" ? /学名|拉丁|保护|濒危|三有|IUCN/i : /学名|拉丁|保护|濒危|三有|IUCN|毒|安全|风险/i;
    if (!label || !value || Array.from(label).length > 12 || excluded.test(label)) continue;
    if (/国家[一二12ⅠⅡ]级|三有动物|(?:极危|濒危|易危|近危)|\b(?:EX|EW|CR|EN|VU|NT|IUCN)\b/i.test(value)) continue;
    const canonical = /^(原生地|原产地区|原产区域)$/.test(label) ? "原产地" : /^(俗名|俗称|别称)$/.test(label) ? "别名" : label;
    if (!candidates.some((tag) => tag.label === canonical)) candidates.push({ label: canonical, value });
  }
  const origin = facts.geography_tags ? geographyTag(facts.geography_tags)
    : facts.origin_widespread === true ? undefined : candidates.find((tag) => tag.label === "原产地") ?? { label: "原产地", value: "待核实" };
  const selected = verifiedConservationTag(facts.category === "insect" ? facts.verification.insect_conservation : facts.verification.animal_conservation);
  const tags: PlantTag[] = [...(origin ? [origin] : []), ...(selected ? [selected] : [])];
  // Ordinary tags remain the model's choice; only missing fields use known facts.
  const extras = candidates.filter((tag) => tag.label !== "原产地" && !(facts.geography_tags && geographyLabel(tag.label)));
  for (const [label, rawName] of [["科名", facts.taxonomy.family], ["属名", facts.taxonomy.genus]]) {
    const value = inline(rawName).replace(/\s*[（(].*$/, "");
    if (value && !/未知|未提供|待定/.test(value)) extras.push({ label, value });
  }
  facts.key_visual_features.slice(0, 3).forEach((feature, index) => {
    if (inline(feature)) extras.push({ label: ["形态特点", "辨识特点", "外观特征"][index], value: inline(feature) });
  });
  extras.push({ label: "资料状态", value: "待核实" }, { label: "观察建议", value: "补充形态细节" }, { label: "鉴别建议", value: "核对近似物种" }, { label: "辨识依据", value: "待补充" });
  for (const extra of extras) {
    if (tags.length === 4) break;
    if (!tags.some((tag) => tag.label === extra.label)) tags.push(extra);
  }
  return tags;
}

/** Keep tags in saved/exported/chat reports without duplicating them in the UI body. */
export function animalBodyMarkdown(markdown: string, appearance?: string): string {
  const divider = markdown.indexOf("\n\n");
  const header = markdown.slice(0, divider).split(" · ");
  const isTagHeader = divider >= 0 && header.length === 4 && header.every((item) => /^[^：:\n]{1,12}：.+$/.test(item));
  const body = isTagHeader ? markdown.slice(divider + 2) : markdown;
  // Strip only the exact structured introduction, leaving the original body intact.
  return appearance && (body === appearance || body.startsWith(`${appearance}\n\n`))
    ? body.slice(appearance.length).replace(/^\n\n/, "") : body;
}

export function animalTagsToMarkdown(markdown: string, tags: PlantTag[], appearance?: string, profile?: AnimalProfile): string {
  return [tags.map((tag) => `${tag.label}：${tag.value}`).join(" · "), appearance,
    profile ? animalProfileToMarkdown(profile) : animalBodyMarkdown(markdown, appearance)].filter(Boolean).join("\n\n").trim();
}
