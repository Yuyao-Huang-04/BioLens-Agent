"use client";

import { ChevronDown, ExternalLink } from "lucide-react";
import { useId, useState } from "react";
import type { Taxonomy } from "@/lib/schema";
import {
  formatTaxonomySummary,
  getTaxonomySummaryItems,
  getTaxonomyDetailItems,
} from "@/lib/taxonomy";

export function TaxonomyDetails({ taxonomy }: { taxonomy: Taxonomy }) {
  const details = getTaxonomyDetailItems(taxonomy);
  const hasHybrid = details.some(item => item.rank === "hybrid");
  return (
    <dl className="space-y-1.5 text-xs leading-relaxed">
      {details.map(({ rank, label, value }) => (
        <div key={rank} className="flex items-baseline gap-3">
          <dt className={`${hasHybrid ? "w-10" : "w-4"} shrink-0 whitespace-nowrap font-medium text-[#8C968E]`}>{label}</dt>
          <dd className={`min-w-0 break-words ${value ? "text-[#2D3830]" : "text-[#8C968E]"}`}>{value || "未提供"}</dd>
        </div>
      ))}
    </dl>
  );
}

export function TaxonomyDisclosure({ taxonomy, taxonId }: {
  taxonomy: Taxonomy;
  taxonId?: number;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const source = taxonomy.source === "inaturalist" ? "iNaturalist"
    : taxonomy.source === "mock" ? "演示数据" : "模型（分类库暂未补全）";
  const summaryItems = getTaxonomySummaryItems(taxonomy);
  const summaryText = formatTaxonomySummary(taxonomy);
  const details = getTaxonomyDetailItems(taxonomy);
  const hasHybrid = details.some(item => item.rank === "hybrid");
  const summaryTitle = summaryItems.length > 0
    ? `${summaryItems.map((item) => item.label).join("、")}来源：${source}`
    : `分类来源：${source}`;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-[#8C968E]">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={open ? "收起完整分类" : "展开完整分类"}
          title={hasHybrid ? "查看完整分类及杂交种" : "查看界、门、纲、目、科、属、种"}
          onClick={() => setOpen(value => !value)}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition hover:bg-[#EFF4F0] hover:text-[#1E4D36] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1E4D36]"
        >
          <ChevronDown className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
        <span className="text-[#5B675E]" title={summaryTitle}>
          {summaryText}
        </span>
      </div>

      {open && (
        <section id={panelId} aria-label="完整生物分类" className="mt-2 rounded-xl border border-[#E8E6DF] bg-[#FAF9F6] px-3.5 py-3">
          <TaxonomyDetails taxonomy={taxonomy} />
          <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[#E8E6DF] pt-2 text-[10px] text-[#8C968E]">
            <span>分类来源：{source}</span>
            {taxonomy.source === "inaturalist" && taxonId && (
              <a href={`https://www.inaturalist.org/taxa/${taxonId}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[#1E4D36] hover:underline">
                查看分类档案 <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
              </a>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
