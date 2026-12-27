"use client";

import { Brain, Check, ChevronDown, Cpu } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatTokenCount } from "@/lib/context-window";
import {
  formatModelPricePair,
  type HarnessThinkingLevel,
  MODEL_FAMILY_LABELS,
  type ModelFamily,
  type ModelOption,
  THINKING_LEVEL_META,
} from "@/lib/model-spec";

type ModelSelectorProps = {
  models: ModelOption[];
  selectedModelId: string;
  thinkingLevel: HarnessThinkingLevel;
  defaultModelId?: string;
  disabled?: boolean;
  compact?: boolean;
  defaultOpen?: boolean;
  onSelectModel: (modelId: string) => void;
  onSelectThinkingLevel: (level: HarnessThinkingLevel) => void;
};

const FAMILY_ORDER: ModelFamily[] = ["gemma-4", "gemini-3", "gemini-4", "other"];

function formatThinkingRange(levels: readonly HarnessThinkingLevel[]): string {
  if (levels.length === 0) return "";
  if (levels.length === 1) return levels[0];
  if (levels.length === 2) return `${levels[0]} / ${levels[1]}`;
  return `${levels[0]}–${levels[levels.length - 1]}`;
}

export function ModelSelector({
  models,
  selectedModelId,
  thinkingLevel,
  defaultModelId,
  disabled = false,
  compact = false,
  defaultOpen = false,
  onSelectModel,
  onSelectThinkingLevel,
}: ModelSelectorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(defaultOpen);

  const activeModel = useMemo(
    () =>
      models.find(
        (m) => m.id.toLowerCase() === selectedModelId.trim().toLowerCase(),
      ) ?? models[0],
    [models, selectedModelId],
  );

  const groupedModels = useMemo(() => {
    const groups = new Map<ModelFamily, ModelOption[]>();
    for (const model of models) {
      const existing = groups.get(model.family) ?? [];
      existing.push(model);
      groups.set(model.family, existing);
    }
    return FAMILY_ORDER.flatMap((family) => {
      const items = groups.get(family);
      return items && items.length > 0 ? [{ family, items }] : [];
    });
  }, [models]);

  const effectiveOpen = open && !disabled;

  useEffect(() => {
    if (!effectiveOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [effectiveOpen]);

  if (!activeModel) return null;

  const activeThinkingMeta = THINKING_LEVEL_META[thinkingLevel];
  const activeContextLabel = formatTokenCount(activeModel.contextWindow);
  const activePriceLabel = formatModelPricePair(activeModel.pricing);

  return (
    <div ref={containerRef} className="relative inline-flex max-w-full items-center align-middle">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={effectiveOpen}
        aria-label={`选择推理模型与思考深度，当前为 ${activeModel.displayName}（${activeThinkingMeta.label}思考，${activeContextLabel} 上下文）`}
        title={
          disabled
            ? "识别进行中，完成后可切换模型或思考深度"
            : `${activeModel.displayName} · ${activeThinkingMeta.shortLabel} · ${activeContextLabel} · ${activePriceLabel}`
        }
        className="control control-secondary model-trigger"
      >
        <Cpu size={16} className="shrink-0 text-pine" strokeWidth={1.8} />
        <span className="truncate font-semibold">
          {activeModel.displayName}
        </span>
        <span className="model-depth shrink-0">
          {activeThinkingMeta.label}
        </span>
        {!compact && (
          <span className="hidden shrink-0 font-mono text-[11px] text-secondary xl:inline-flex">
            {activeContextLabel}
          </span>
        )}
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-caption transition-transform ${
            effectiveOpen ? "rotate-180 text-pine" : ""
          }`}
          strokeWidth={1.8}
        />
      </button>

      {effectiveOpen && (
        <div
          role="dialog"
          aria-label="选择推理模型与思考深度"
          className="model-popover absolute top-full right-0 z-50 mt-2 flex max-h-[min(78vh,620px)] w-[min(calc(100vw-1.5rem),420px)] flex-col overflow-hidden rounded-2xl border border-edge bg-surface shadow-xl"
        >
          {/* Thinking Depth Controls */}
          <div className="shrink-0 border-b border-rule bg-canvas px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                <Brain className="h-3.5 w-3.5 text-pine" strokeWidth={1.8} />
                <span>思考深度</span>
                <span className="rounded-full bg-mint px-2 py-0.5 font-mono text-[10px] font-medium text-pine">
                  {thinkingLevel}
                </span>
              </div>
              <span className="truncate text-[11px] text-secondary">
                {activeThinkingMeta.description}
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label="思考深度档位"
              className="mt-2.5 flex gap-1 rounded-xl border border-line bg-surface p-1"
            >
              {activeModel.supportedThinkingLevels.map((level) => {
                const selected = thinkingLevel === level;
                const meta = THINKING_LEVEL_META[level];

                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    title={`${meta.label} (${level})：${meta.description}`}
                    onClick={() => onSelectThinkingLevel(level)}
                    className={`flex min-h-10 flex-1 flex-col items-center justify-center rounded-lg px-1 py-1.5 text-center transition ${
                      selected
                        ? "control control-primary"
                        : "text-body hover:bg-mint hover:text-pine"
                    }`}
                  >
                    <span className="text-[11px] font-medium leading-tight">
                      {meta.label}
                    </span>
                    <span
                      className={`mt-0.5 font-mono text-[9px] leading-none ${
                        selected ? "text-on-action/80" : "text-caption"
                      }`}
                    >
                      {meta.shortLabel}
                    </span>
                  </button>
                );
              })}
            </div>

            <p className="mt-2 text-[10.5px] text-caption">
              仅展示 {activeModel.displayName} 支持的档位；切换模型时会自动匹配兼容档位。
            </p>
          </div>

          {/* Model List Header */}
          <div className="flex shrink-0 items-center justify-between border-b border-rule px-4 py-2 text-[10.5px] text-caption">
            <span>可选模型（{models.length} 款 · 均支持多图与工具调用）</span>
            <span className="font-mono">输入 / 输出 · per 1M tok</span>
          </div>

          {/* Scrollable Grouped Model List */}
          <div className="subtle-scroll min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
            {groupedModels.map(({ family, items }) => (
              <div key={family} className="mb-2.5 last:mb-0">
                <div className="px-2 py-1 text-[10.5px] font-semibold tracking-wide text-caption">
                  {MODEL_FAMILY_LABELS[family]}
                </div>
                <div className="space-y-1">
                  {items.map((model) => {
                    const isSelected =
                      model.id.toLowerCase() === activeModel.id.toLowerCase();
                    const isDefault =
                      Boolean(defaultModelId) &&
                      model.id.toLowerCase() === defaultModelId?.toLowerCase();
                    const ctxLabel = formatTokenCount(model.contextWindow);
                    const priceLabel = formatModelPricePair(model.pricing);
                    const isFreeModel =
                      model.pricing.inputPerMillionUsd === 0 &&
                      model.pricing.outputPerMillionUsd === 0;

                    return (
                      <button
                        key={model.id}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => onSelectModel(model.id)}
                        className={`group flex w-full items-start justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition ${
                          isSelected
                            ? "border-pine/40 bg-mint/80"
                            : "border-transparent bg-surface hover:border-line hover:bg-canvas"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`text-xs font-semibold ${
                                isSelected ? "text-pine" : "text-ink"
                              }`}
                            >
                              {model.displayName}
                            </span>
                            {isDefault && (
                              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[9.5px] font-medium text-secondary">
                                默认
                              </span>
                            )}
                            {isSelected && (
                              <Check
                                className="h-3.5 w-3.5 shrink-0 text-pine"
                                strokeWidth={2.2}
                              />
                            )}
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-caption">
                            <span className="truncate">{model.id}</span>
                            <span>·</span>
                            <span className="rounded bg-muted px-1 py-0.25 text-secondary">
                              {ctxLabel}
                            </span>
                            <span className="rounded bg-muted px-1 py-0.25 text-secondary">
                              {formatThinkingRange(model.supportedThinkingLevels)}
                            </span>
                          </div>

                          <p className="mt-1 text-[11px] leading-snug text-secondary">
                            {model.tagline}
                          </p>

                          {model.pricing.promoNote && (
                            <p className="mt-0.5 text-[10px] text-caution">
                              {model.pricing.promoNote}
                            </p>
                          )}
                        </div>

                        {/* Pricing Column */}
                        <div className="flex shrink-0 flex-col items-end text-right">
                          <span
                            className={`font-mono text-[11.5px] font-semibold tabular-nums ${
                              isFreeModel
                                ? "text-pine"
                                : model.pricing.freeTier
                                  ? "text-ink"
                                  : "text-caution"
                            }`}
                          >
                            {priceLabel}
                          </span>
                          <span
                            className={`mt-1 inline-flex items-center rounded-full px-1.5 py-0.5 text-[9.5px] font-medium ${
                              isFreeModel
                                ? "bg-mint text-pine"
                                : model.pricing.freeTier
                                  ? "bg-mint text-pine"
                                  : "bg-caution-soft text-caution"
                            }`}
                          >
                            {model.pricing.note ??
                              (model.pricing.freeTier ? "含免费层" : "仅付费层")}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* Footer Note */}
          <div className="shrink-0 border-t border-rule bg-canvas px-4 py-2 text-[10px] leading-relaxed text-caption">
            参考 Google AI Studio 标准 API 定价（USD / 1M tokens，输出含思考 Token），以官方实时计费为准。
          </div>
        </div>
      )}
    </div>
  );
}
