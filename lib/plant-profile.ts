import type { AgentIdentifyResponse, PlantProfile, PlantSection, PlantTag } from "./schema";
import { cleanLatexNotation } from "./text-sanitize";
import { verifiedConservationTag } from "./conservation-tags";
import { geographyTag, geographyLabel } from "./geography-tags";

type Identification = NonNullable<AgentIdentifyResponse["identification"]>;
type PlantFacts = Pick<Identification, "key_visual_features" | "taxonomy" | "habitat_and_care" | "risk_notes" | "verification" | "origin_widespread" | "geography_tags">;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? cleanLatexNotation(value).trim() : "";
}

function inline(value: unknown): string {
  return text(value).replace(/^\s*#{1,6}\s*/gm, "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

function tag(label: string, value: string, detail?: string): PlantTag {
  return {
    label,
    value,
    ...(detail ? { detail } : {}),
  };
}

function normalizeTags(raw: Record<string, unknown>, facts: PlantFacts): PlantTag[] {
  const candidates: PlantTag[] = [];
  for (const item of Array.isArray(raw.tags) ? raw.tags.slice(0, 40) : []) {
    const candidate = record(item);
    const label = inline(candidate.label).replace(/[：:]$/, "");
    const value = inline(candidate.value);
    if (!label || Array.from(label).length > 12 || !value || /学名|拉丁|毒|安全|风险|保护|濒危|IUCN/i.test(label)) continue;
    const canonical = /^(生长地|原产地区|原生地)$/.test(label) ? "原产地"
      : /^(花季|开花期)$/.test(label) ? "花期"
      : /^(俗名|俗称|别称)$/.test(label) ? "别名"
      : /^(香气|香味|芳香|香气强度)$/.test(label) ? "香气浓度" : label;
    if (!candidates.some((existing) => existing.label === canonical)) {
      candidates.push(tag(canonical, value, inline(candidate.detail) || undefined));
    }
  }

  const find = (label: string) => candidates.find((candidate) => candidate.label === label);
  const fragrance = find("香气浓度");
  const tags: PlantTag[] = [];
  const conservation = verifiedConservationTag(facts.verification.plant_conservation);
  if (conservation) tags.push(conservation);
  if (raw.fragrance_featured === true && fragrance && !/^(无|无香|无明显香气|无特色|待核实|未提供)$/.test(fragrance.detail || fragrance.value)) {
    tags.push(fragrance);
  }
  // The model decides whether flowering time belongs in this plant's four tags.
  const flowering = find("花期");
  if (flowering) tags.push(flowering);
  if (facts.geography_tags) {
    const selected = geographyTag(facts.geography_tags);
    if (selected) tags.push(selected);
  } else if (facts.origin_widespread !== true) tags.push(find("原产地") ?? tag("原产地", "待核实"));
  const extras = candidates.filter((candidate) => !["香气浓度", "花期", "原产地"].includes(candidate.label)
    && !(facts.geography_tags && geographyLabel(candidate.label)));
  // Fallbacks reuse returned facts; they never force a flowering tag or invent an origin.
  for (const [label, value] of [["科名", facts.taxonomy.family], ["属名", facts.taxonomy.genus]]) {
    const chineseName = inline(value).replace(/\s*[（(].*$/, "");
    if (chineseName && !/未知|未提供|待定/.test(chineseName)) extras.push(tag(label, chineseName));
  }
  for (const feature of facts.key_visual_features.slice(0, 2)) {
    if (inline(feature)) extras.push(tag(extras.some((item) => item.label === "形态特征") ? "辨识特点" : "形态特征", inline(feature)));
  }
  extras.push(tag("观察重点", "叶花茎果"), tag("鉴别建议", "补充细节"), tag("资料状态", "待核实"), tag("记录建议", "补充清晰照片"));
  for (const extra of extras) {
    if (tags.length === 4) break;
    if (!tags.some((existing) => existing.label === extra.label)) tags.push(extra);
  }
  return tags;
}

function section(value: unknown): PlantSection {
  const raw = record(value);
  return {
    title: Array.from(inline(raw.title)).slice(0, 30).join(""),
    paragraph: text(raw.paragraph).replace(/^\s*#{1,6}\s*/gm, ""),
    points: (Array.isArray(raw.points) ? raw.points : []).map(inline)
      .map((point) => point.replace(/^[-*•]\s*/, "")).filter(Boolean).slice(0, 10),
  };
}

function hasContent(value: PlantSection): boolean {
  return Boolean(value.paragraph || value.points.length);
}

function withPoints(value: PlantSection): PlantSection {
  if (value.points.length) return value;
  if (value.paragraph) return { ...value, paragraph: "", points: [value.paragraph] };
  return { ...value, paragraph: "", points: ["相关细节待进一步核实。"] };
}

function appearance(value: unknown, facts: PlantFacts): string {
  const description = inline(value) || inline(facts.key_visual_features[0]) || "植物姿态映入眼帘";
  const parts = description.split(/—+|--+|–/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) return `${parts[0].replace(/[，。；,;]+$/, "")}——${parts.slice(1).join("，")}`;
  const split = description.search(/[，；。]/);
  if (split > 0 && split < description.length - 1) {
    return `${description.slice(0, split)}——${description.slice(split + 1).trim()}`;
  }
  return `${description.replace(/[，。；,;]+$/, "")}——细部形态见下文。`;
}

function noticeType(raw: Record<string, unknown>, facts: PlantFacts): PlantProfile["notice_type"] {
  const safetyText = facts.risk_notes ?? "";
  const riskText = safetyText.replace(/(?:未见|未发现|没有|暂无|无|不具备|不具有)[^，。；;!！?？\n]{0,10}?(?:毒性(?:风险)?|中毒风险|致敏风险|致命风险|毒素|毒害|毒)/g, "");
  // A controlled-use label must never soften an explicit severe toxicity warning.
  if (/剧毒|致命|高毒|急性肾衰/.test(riskText)) return "safety";
  if (raw.notice_type === "usage") return "usage";
  if (raw.notice_type === "safety" || /有毒|毒性|中毒|致敏|误食风险/.test(riskText)) return "safety";
  return "none";
}

/** Normalize new model responses. Stored legacy reports remain untouched. */
export function normalizePlantProfile(value: unknown, facts: PlantFacts): PlantProfile {
  const raw = record(value);
  const sections = (Array.isArray(raw.sections) ? raw.sections.slice(0, 12) : []).map(section);
  const first = sections[0] && hasContent(sections[0]) ? sections[0] : {
    title: "辨识要点", paragraph: "", points: facts.key_visual_features.map(inline).filter(Boolean),
  };
  if (!hasContent(first)) first.paragraph = "当前影像的关键形态尚待进一步核对，可补充叶、花、茎及整体姿态的清晰照片。";
  const remaining = sections.slice(1).filter((item) => hasContent(item));
  const isNotice = (item: PlantSection) => /安全|温馨|毒性|风险|禁忌/.test(item.title);
  const second = remaining.find((item) => !isNotice(item)) ?? {
    title: "栽培与观赏", paragraph: text(facts.habitat_and_care), points: [],
  };
  if (!hasContent(second)) second.paragraph = "结合植株实际生长环境安排观察与养护，并留意光照、水分和通风。";
  if (!second.title || second.title === "辨识要点") second.title = "栽培与观赏";
  const notice = noticeType(raw, facts);
  let last = remaining.filter((item) => item !== second).at(-1);
  if (notice !== "none") {
    const expected = notice === "safety" ? "安全提醒" : "温馨提示";
    // Replace an incompatible usage section if the safety guard upgraded its risk.
    if (!last || (notice === "safety" && (raw.notice_type === "usage" || !isNotice(last)))) {
      const riskText = text(facts.risk_notes);
      last = {
        title: expected,
        paragraph: riskText,
        points: riskText ? [] : ["请留意接触与误食风险，图像识别不能作为食用或入药依据。"],
      };
    }
    last = { ...last, title: expected };
    if (notice === "usage" && !/图像识别不能作为|图片.*(?:食用|入药).*依据/.test(`${last.paragraph} ${last.points.join(" ")}`)) {
      last.points = [...last.points, "图像识别不能作为食用或入药依据，具体用量与禁忌须依据可靠资料并咨询专业人员。"];
    }
  } else if (!last || !last.title || last.title === second.title || last.title === "辨识要点") {
    last = { title: "观察与记录", paragraph: "", points: ["结合整体姿态与叶、花、茎等细节记录形态，留意不同生长阶段的变化。"] };
  }
  const normalizedLast = withPoints(last);
  const protection = facts.verification.plant_conservation?.protection;
  if (protection && !`${normalizedLast.paragraph} ${normalizedLast.points.join(" ")}`.includes(protection.level)) {
    normalizedLast.points = [
      ...normalizedLast.points,
      `该物种列入国家重点保护野生植物名录（${protection.level}），请勿采挖野生植株；标签描述物种的野生保护归属，不能据此判断当前个体的来源。`,
    ];
  }
  const tags = normalizeTags(raw, facts);
  return {
    fragrance_featured: tags.some((item) => item.label === "香气浓度"),
    tags,
    appearance: appearance(raw.appearance, facts),
    sections: [withPoints({ ...first, title: "辨识要点" }), withPoints(second), normalizedLast],
    notice_type: notice,
    fun_fact: inline(raw.fun_fact) || "暂未获得可靠的趣闻资料，待核实后补充。",
  };
}

/** One source of report text for export, follow-up context and saved records. */
export function plantProfileToMarkdown(profile: PlantProfile): string {
  const lines = [profile.tags.map((item) => `${item.label}：${item.detail || item.value}`).join(" · "), "", profile.appearance];
  for (const item of profile.sections) {
    lines.push("", `### ${item.title}`, "");
    if (item.paragraph) lines.push(item.paragraph, "");
    lines.push(...item.points.map((point) => `- ${point}`));
  }
  lines.push("", "### 小趣闻", "", profile.fun_fact);
  return lines.join("\n");
}
