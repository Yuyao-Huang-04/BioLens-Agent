// The visual sentence, four-tag selection and article shape share the fauna contract.
// Normalizers inspect the category to keep conservation evidence and free topics separate.
export { normalizeAnimalTags as normalizeInsectTags, normalizeAnimalAppearance as normalizeInsectAppearance,
  animalTagsToMarkdown as insectReportToMarkdown } from "./animal-tags";
import { normalizeAnimalProfile } from "./animal-profile";
import type { AgentIdentifyResponse, InsectProfile } from "./schema";

export function normalizeInsectProfile(value: unknown, facts: NonNullable<AgentIdentifyResponse["identification"]>): InsectProfile {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const profile: InsectProfile = normalizeAnimalProfile(value, facts);
  const summary = (facts.risk_notes ?? "").trim();
  const riskText = summary
    .replace(/(?:无|没有|未见|暂无|不具备|不具有)[^，。；;!?！？\n]{0,10}?(?:毒性|毒液|毒牙|毒毛|毒素|毒|蜇刺|蛰刺|致敏|危害|风险)/g, "");
  const explicit = raw.health_risk_section === 2 || raw.health_risk_section === 3 ? raw.health_risk_section : undefined;
  const hazardous = Boolean(explicit) ||
    /有毒|毒液|毒牙|毒毛|毒素|中毒|蜇刺|蛰刺|致敏|过敏|皮炎|咬伤|叮咬|病原|传病|传播疾病|寄生.*(?:人|宠物|人体)|呼吸困难|坏死/.test(riskText);
  if (hazardous) {
    profile.health_risk_section = explicit ?? 3;
    const section = profile.sections[profile.health_risk_section - 1];
    if (!explicit) section.title = "接触与健康";
    const protection = facts.verification.insect_conservation?.protection;
    const riskParagraphs = summary
      .split(/\n\s*\n/)
      .map((item) => item.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const allContent = () =>
      profile.sections.map((item) => `${item.paragraph} ${item.points.join(" ")}`).join(" ");
    for (const note of riskParagraphs) {
      if (
        protection &&
        allContent().includes(protection.level) &&
        note.includes(protection.level) &&
        /政府公开名录/.test(note)
      ) {
        continue;
      }
      if (!`${section.paragraph} ${section.points.join(" ")}`.includes(note)) {
        section.points.push(note);
      }
    }
  }
  return profile;
}
