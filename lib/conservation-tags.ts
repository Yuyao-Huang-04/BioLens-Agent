import type { AnimalConservation, PlantConservation, PlantTag } from "./schema";

export const IUCN_CHINESE_LEVELS = {
  EX: "灭绝", EW: "野外灭绝", CR: "极危", EN: "濒危", VU: "易危", NT: "近危",
} as const;

/** Choose once per result. Keep the choice when re-rendering, saving or exporting. */
export function selectConservationTag(assessment: PlantConservation, random?: () => number): PlantConservation;
export function selectConservationTag(assessment: AnimalConservation, random?: () => number): AnimalConservation;
export function selectConservationTag(
  assessment: AnimalConservation,
  random: () => number = Math.random,
): AnimalConservation {
  const choices: NonNullable<AnimalConservation["selected_tag"]>[] = [];
  if (assessment.protection) choices.push({ label: "保护级别", value: assessment.protection.level });
  if (assessment.iucn) choices.push({ label: "濒危等级", value: assessment.iucn.level });
  const saved = assessment.selected_tag;
  if (saved && choices.some((choice) => choice.label === saved.label && choice.value === saved.value)) return assessment;
  const selected = choices.length === 2 ? choices[random() < 0.5 ? 0 : 1] : choices[0];
  return { ...assessment, selected_tag: selected };
}

/** Only use the server-checked selection; model-authored labels are ignored. */
export function verifiedConservationTag(assessment?: AnimalConservation): PlantTag | undefined {
  const selected = assessment?.selected_tag;
  if (!selected) return undefined;
  if (selected.label === "保护级别" && selected.value === assessment?.protection?.level) return selected;
  if (selected.label === "濒危等级" && selected.value === assessment?.iucn?.level) return selected;
  return undefined;
}
