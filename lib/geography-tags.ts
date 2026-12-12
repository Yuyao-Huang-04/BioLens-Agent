import type { GeographyTags, PlantTag } from "./schema";
import { cleanLatexNotation } from "./text-sanitize";

/** Judge value in the model; choose between valid candidates once on the server. */
export function selectGeographyTag(state: GeographyTags, random: () => number = Math.random): GeographyTags {
  const choices = (["原产地", "分布"] as const).filter((label) => {
    const candidate = label === "原产地" ? state.origin : state.distribution;
    return candidate.valuable && candidate.value.trim() && !/^(?:未知|待核实|不详|未提供|暂无资料)$/.test(candidate.value.trim());
  });
  if (state.selected && choices.includes(state.selected)) return state;
  return { ...state, selected: choices.length === 2 ? choices[random() < 0.5 ? 0 : 1] : choices[0] };
}

/** Model-authored selections are ignored; the server makes the initial draw. */
export function normalizeGeographyTags(value: unknown): GeographyTags {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const candidate = (value: unknown) => {
    const row = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return {
      valuable: row.valuable === true,
      value: typeof row.value === "string"
        ? cleanLatexNotation(row.value).replace(/\s+/g, " ").trim()
        : "",
    };
  };
  return selectGeographyTag({ origin: candidate(raw.origin), distribution: candidate(raw.distribution) });
}

export function geographyTag(state: GeographyTags): PlantTag | undefined {
  const selected = selectGeographyTag(state);
  state.selected = selected.selected;
  if (!selected.selected) return undefined;
  return { label: selected.selected, value: (selected.selected === "原产地" ? selected.origin : selected.distribution).value };
}

export function geographyLabel(label: string): boolean {
  return /^(原产地|原生地|生长地|原产地区|原产区域|原生区域|原生分布|原生分布区|分布|分布地|分布区|分布范围|地理分布|自然分布|分布区域|主要分布)$/.test(label);
}
