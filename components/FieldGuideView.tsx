"use client";

import {
  AlertTriangle,
  BookOpen,
  Calendar,
  MapPin,
  Search,
  Star,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FieldGuideEntry } from "@/lib/schema";
import { SafeImage } from "./SafeImage";

type FieldGuideViewProps = {
  entries: FieldGuideEntry[];
  onOpenEntry: (entry: FieldGuideEntry) => void;
  onToggleFavorite: (id: string) => void;
  onDeleteEntry: (id: string) => void;
};

type CategoryFilter = "all" | "plant" | "fungi" | "insect" | "animal" | "favorite";

export function FieldGuideView({
  entries,
  onOpenEntry,
  onToggleFavorite,
  onDeleteEntry,
}: FieldGuideViewProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CategoryFilter>("all");
  const [pendingDelete, setPendingDelete] = useState<FieldGuideEntry | null>(
    null,
  );

  useEffect(() => {
    if (!pendingDelete) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPendingDelete(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingDelete]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      const id = entry.result.identification;
      if (filter === "favorite" && !entry.favorite) return false;
      if (
        filter !== "all" &&
        filter !== "favorite" &&
        id?.category !== filter
      ) {
        return false;
      }

      if (!q) return true;
      const haystack = [
        id?.common_name ?? "",
        id?.scientific_name ?? "",
        id?.taxonomy.family ?? "",
        entry.context?.locationName ?? "",
        entry.userNote ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [entries, filter, query]);

  return (
    <div className="space-y-5">
      {/* Gallery Header */}
      <div className="rounded-3xl border border-[#E8E6DF] bg-white p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="font-editorial text-xl font-semibold tracking-tight text-[#1B241E]">
              自然观察图鉴
            </h2>
            <p className="mt-0.5 text-xs text-[#8C968E]">
              离线持久化存于本地浏览器 · 共收录 {entries.length} 份标本档案
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[#8C968E]"
              strokeWidth={1.6}
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="检索物种名、拉丁名或地点"
              className="min-h-[40px] w-full rounded-full border border-[#E2DFD7] bg-[#FAF9F6] pr-4 pl-10 text-xs text-[#1B241E] placeholder:text-[#8C968E] focus:border-[#1E4D36] focus:bg-white focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-1.5 border-t border-[#EFECE6] pt-4">
          {(
            [
              { key: "all", label: "全部" },
              { key: "favorite", label: "星标" },
              { key: "plant", label: "植物" },
              { key: "fungi", label: "真菌" },
              { key: "insect", label: "昆虫" },
              { key: "animal", label: "动物" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setFilter(tab.key)}
              className={`min-h-[32px] rounded-full px-3.5 text-xs font-medium transition ${
                filter === tab.key
                  ? "bg-[#1E4D36] text-white"
                  : "bg-[#F4F3EE] text-[#5B675E] hover:text-[#1B241E]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Empty State */}
      {filtered.length === 0 ? (
        <div className="rounded-3xl border border-[#E8E6DF] bg-white p-10 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[#F4F3EE] text-[#8C968E]">
            <BookOpen className="h-5 w-5" strokeWidth={1.6} />
          </div>
          <p className="font-editorial mt-3 text-base font-semibold text-[#1B241E]">
            {entries.length === 0 ? "图鉴馆藏尚空" : "未检索到匹配档案"}
          </p>
          <p className="mt-1 text-xs text-[#8C968E]">
            {entries.length === 0
              ? "完成一次自然生物识别后，点击「收藏」即可将其纳入私人图鉴。"
              : "尝试调整检索关键词或切换上方分类标签。"}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((entry) => {
            const id = entry.result.identification;
            return (
              <article
                key={entry.id}
                className="group flex flex-col overflow-hidden rounded-3xl border border-[#E8E6DF] bg-white transition hover:border-[#1E4D36]/40"
              >
                <button
                  type="button"
                  onClick={() => onOpenEntry(entry)}
                  className="relative aspect-[4/3] w-full overflow-hidden bg-[#F4F3EE] text-left"
                >
                  <SafeImage
                    src={
                      entry.thumbnails[0] ??
                      id?.verification.reference_image_url
                    }
                    alt={id?.common_name ?? "生物标本"}
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                  />
                </button>

                <div className="flex flex-1 flex-col p-4">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onOpenEntry(entry)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <h3 className="font-editorial truncate text-base font-semibold text-[#1B241E] group-hover:text-[#1E4D36]">
                        {id?.common_name ?? "未命名档案"}
                      </h3>
                      {id?.scientific_name && (
                        <p className="font-serif-latin mt-0.5 truncate text-xs italic text-[#8C968E]">
                          {id.scientific_name}
                        </p>
                      )}
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => onToggleFavorite(entry.id)}
                        aria-label="星标收藏"
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[#8C968E] transition hover:bg-[#F4F3EE]"
                      >
                        <Star
                          className={`h-4 w-4 ${
                            entry.favorite
                              ? "fill-[#D99B26] text-[#D99B26]"
                              : ""
                          }`}
                          strokeWidth={1.6}
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => setPendingDelete(entry)}
                        aria-label="删除档案"
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[#8C968E] transition hover:bg-[#FEF3F2] hover:text-[#B42318]"
                      >
                        <Trash2 className="h-4 w-4" strokeWidth={1.6} />
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[#EFECE6] pt-2.5 text-[11px] text-[#8C968E]">
                    <span className="inline-flex items-center gap-1">
                      <Calendar className="h-3 w-3" />
                      {new Date(entry.createdAt).toLocaleDateString("zh-CN")}
                    </span>
                    {entry.context?.locationName && (
                      <span className="inline-flex items-center gap-1 truncate">
                        <MapPin className="h-3 w-3 shrink-0" />
                        {entry.context.locationName}
                      </span>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {pendingDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-guide-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4 backdrop-blur-[2px]"
          onClick={() => setPendingDelete(null)}
        >
          <div
            className="w-full max-w-sm rounded-3xl border border-[#E8E6DF] bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#FEF3F2] text-[#B42318]">
                <AlertTriangle className="h-5 w-5" strokeWidth={1.8} />
              </div>
              <div className="min-w-0">
                <h3
                  id="delete-guide-title"
                  className="font-editorial text-base font-semibold text-[#1B241E]"
                >
                  确认删除这份图鉴档案？
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-[#5B675E]">
                  即将删除「
                  <span className="font-medium text-[#1B241E]">
                    {pendingDelete.result.identification?.common_name ??
                      "未命名档案"}
                  </span>
                  」，本地保存的标本报告与对话记录将被永久移除且无法恢复。
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setPendingDelete(null)}
                className="inline-flex min-h-[38px] items-center justify-center rounded-full border border-[#E2DFD7] bg-white px-4 text-xs font-medium text-[#5B675E] transition hover:bg-[#F4F3EE] hover:text-[#1B241E]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  onDeleteEntry(pendingDelete.id);
                  setPendingDelete(null);
                }}
                className="inline-flex min-h-[38px] items-center justify-center rounded-full bg-[#B42318] px-4 text-xs font-medium text-white transition hover:bg-[#911C12]"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
