import type { AgentIdentifyResponse, AnimalProfile, PlantSection } from "./schema";
import { cleanLatexNotation } from "./text-sanitize";

type Facts = NonNullable<AgentIdentifyResponse["identification"]>;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? cleanLatexNotation(value).trim().replace(/^\s*#{1,6}\s*/gm, "") : "";
const inline = (value: unknown) => text(value).replace(/\s+/g, " ");

export function normalizeAnimalProfile(value: unknown, facts: Facts): AnimalProfile {
  const raw = record(value);
  const inputs = Array.isArray(raw.sections) ? raw.sections.slice(0, 3) : [];
  const fallbackPoints = [
    facts.key_visual_features.filter(Boolean),
    [facts.habitat_and_care],
    [facts.risk_notes ?? ""],
  ];
  const defaults = ["辨识要点", "生态与习性", facts.category === "insect" ? "观察与记录" : "相处与保护"];
  const sections: PlantSection[] = defaults.map((title, index) => {
    const section = record(inputs[index]);
    const paragraph = text(section.paragraph);
    const points = (Array.isArray(section.points) ? section.points : []).map(inline)
      .map((point) => point.replace(/^(?:[-*•]|\d+[.)、])\s*/, "")).filter(Boolean).slice(0, 10);
    // A paragraph-only response becomes a point, never a fourth section.
    if (!points.length && paragraph) points.push(paragraph);
    if (!points.length) points.push(...fallbackPoints[index].map(inline).filter(Boolean));
    if (!points.length) points.push("相关细节待进一步核实。");
    const modelTitle = inline(section.title);
    return { title: index === 0 ? title : modelTitle && modelTitle !== "辨识要点" && modelTitle !== "小趣闻"
      ? Array.from(modelTitle).slice(0, 30).join("") : title,
    paragraph: points.length === 1 && points[0] === paragraph ? "" : paragraph, points };
  });
  const last = sections[2];
  const protection = (facts.category === "insect" ? facts.verification.insect_conservation : facts.verification.animal_conservation)?.protection;
  const existingContent = () => (facts.category === "insect" ? sections : [last]).map((section) => `${section.paragraph} ${section.points.join(" ")}`).join(" ");
  if (protection && !existingContent().includes(protection.level)) {
    last.points.push(`政府公开名录核对为${protection.level}${protection.scope_note ? `（${protection.scope_note}）` : ""}；物种列名不能证明本图个体的野生来源，也不能单凭照片判断捕捉、交易或饲养是否合法。`);
  }
  const riskParagraphs = (facts.risk_notes ?? "")
    .split(/\n\s*\n/)
    .map(inline)
    .filter(Boolean);
  if (facts.category !== "insect") {
    for (const note of riskParagraphs) {
      if (
        protection &&
        existingContent().includes(protection.level) &&
        note.includes(protection.level) &&
        /政府公开名录/.test(note)
      ) {
        continue;
      }
      if (!existingContent().includes(note)) {
        const superseded = last.points.findIndex((point) => note.includes(point));
        if (superseded >= 0) last.points[superseded] = note;
        else last.points.push(note);
      }
    }
  }
  return { sections, fun_fact: text(raw.fun_fact) || "暂未取得可核实的趣闻资料。" };
}

export function animalProfileToMarkdown(profile: AnimalProfile): string {
  return [...profile.sections.map((section) => [`## ${section.title}`, section.paragraph,
    section.points.map((point) => `- ${point}`).join("\n")].filter(Boolean).join("\n\n")),
  `## 小趣闻\n\n${profile.fun_fact}`].join("\n\n");
}
