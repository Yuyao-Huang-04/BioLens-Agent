"use client";

import { useLayoutEffect, useRef } from "react";
import type { PlantTag } from "@/lib/schema";

function TagRow({ tags }: { tags: PlantTag[] }) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    let active = true;
    const fit = () => {
      if (!active || !row.clientWidth) return;
      // Measure at the normal size first so widening the report restores it.
      row.style.fontSize = "";
      const rowStyle = getComputedStyle(row);
      const chips = Array.from(row.children);
      const gap = (parseFloat(rowStyle.columnGap) || 0) * (chips.length - 1);
      const naturalWidth = chips.reduce((sum, chip) => sum + chip.getBoundingClientRect().width, gap);
      if (naturalWidth <= row.clientWidth) return;
      const fixedWidth = chips.reduce((sum, chip) => {
        const style = getComputedStyle(chip);
        return sum + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
          + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
      }, gap);
      const ratio = Math.max(0.01, (row.clientWidth - fixedWidth - 1) / (naturalWidth - fixedWidth));
      row.style.fontSize = `${Math.floor(parseFloat(rowStyle.fontSize) * ratio * 100) / 100}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    document.fonts.addEventListener("loadingdone", fit);
    void document.fonts.ready.then(fit);
    return () => {
      active = false;
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", fit);
    };
  }, [tags]);

  return (
    <div ref={rowRef} className="flex min-w-0 items-start gap-2">
      {tags.map((tag, index) => (
        <span
          key={`${tag.label}-${index}`}
          title={`${tag.label}：${tag.detail || tag.value}`}
          className="inline-flex w-fit shrink-0 items-baseline whitespace-nowrap rounded-full border border-[#E5E9DE] bg-[#F1F4EB] px-2.5 py-1.5 leading-relaxed text-[#53634A]"
        >
          <span className="font-medium">{tag.label}：</span>
          <span>{tag.value}</span>
        </span>
      ))}
    </div>
  );
}

export function ProfileTags({ tags, label }: {
  tags: PlantTag[];
  label: string;
}) {
  if (tags.length === 0) return null;

  const rows = Array.from({ length: Math.ceil(tags.length / 2) }, (_, index) =>
    tags.slice(index * 2, index * 2 + 2),
  );

  return (
    <div aria-label={label} className="flex w-full min-w-0 flex-col gap-2 text-[11px] sm:text-xs">
      {rows.map((row, rowIndex) => (
        <TagRow key={rowIndex} tags={row} />
      ))}
    </div>
  );
}
