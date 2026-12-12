import {
  TAXONOMY_LABELS,
  TAXONOMY_RANKS,
  type Taxonomy,
  type TaxonomyRank,
} from "./schema";

/** Ranks eligible for the compact header summary (species is strictly excluded). */
export const SUMMARY_TAXONOMY_RANKS = [
  "kingdom",
  "phylum",
  "class",
  "order",
  "family",
  "genus",
] as const;

export type TaxonomySummaryRank = (typeof SUMMARY_TAXONOMY_RANKS)[number];

export type TaxonomySummaryItem = {
  rank: TaxonomySummaryRank;
  label: string;
  value: string;
};

const TAXONOMY_PLACEHOLDER_PATTERN =
  /^(?:未提供|未知(?:[界门纲目科属种])?|[界门纲目科属种]?待定|待核实|不详|暂无(?:资料)?|无|n\/a|unknown|none|null|-+)$/i;

export function isValidTaxonomyValue(value?: string | null): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (TAXONOMY_PLACEHOLDER_PATTERN.test(trimmed)) return false;
  const withoutParen = trimmed.replace(/\s*[（(][^()（）]*[)）]\s*$/, "").trim();
  if (withoutParen && TAXONOMY_PLACEHOLDER_PATTERN.test(withoutParen)) {
    return false;
  }
  return true;
}

export function cleanOptionalTaxonomyRank(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return isValidTaxonomyValue(value) ? value.trim() : undefined;
}

/** A returned hybrid replaces only an absent species row, preserving any real species ancestor. */
export function getTaxonomyDetailItems(taxonomy: Taxonomy): Array<{ rank: TaxonomyRank | "hybrid"; label: string; value: string }> {
  return TAXONOMY_RANKS.flatMap(rank => {
    const value = isValidTaxonomyValue(taxonomy[rank]) ? taxonomy[rank]!.trim() : "";
    const item = { rank, label: TAXONOMY_LABELS[rank], value };
    if (rank !== "species" || !isValidTaxonomyValue(taxonomy.hybrid)) return [item];
    return [...(value ? [item] : []), { rank: "hybrid" as const, label: "杂交种", value: taxonomy.hybrid.trim() }];
  });
}

/**
 * Pick the lowest up to 2 valid ranks from kingdom..genus, skipping any missing
 * intermediate ranks and strictly excluding species.
 */
export function getTaxonomySummaryItems(
  taxonomy: Partial<Record<TaxonomyRank, string>> | undefined,
): TaxonomySummaryItem[] {
  if (!taxonomy) return [];
  const valid: TaxonomySummaryItem[] = [];
  for (const rank of SUMMARY_TAXONOMY_RANKS) {
    const raw = taxonomy[rank];
    if (isValidTaxonomyValue(raw)) {
      valid.push({
        rank,
        label: TAXONOMY_LABELS[rank],
        value: raw.trim(),
      });
    }
  }
  return valid.slice(-2);
}

export function formatTaxonomySummary(
  taxonomy: Partial<Record<TaxonomyRank, string>> | undefined,
  separator: string = " / ",
): string {
  const items = getTaxonomySummaryItems(taxonomy);
  if (items.length === 0) return "未提供";
  return items.map((item) => item.value).join(separator);
}
