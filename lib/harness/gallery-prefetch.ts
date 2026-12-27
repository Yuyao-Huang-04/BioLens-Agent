import { referenceGallerySearchPlan, type ReferenceGalleryInput } from "../reference-gallery";
import { searchCommonsImages, type CommonsAttempt } from "../wikimedia-commons";
import { referenceImageKey, uniqueReferenceImages } from "../reference-images";
import { createEmptyUsage } from "../context-window";
import type { ReferenceImage, TokenUsage, Verification } from "../schema";
import { addTokenUsage } from "./model-client";
import { normalizeEvidenceQuery as normalize } from "./evidence";
import type { TraceCollector } from "./trace";
import type { ImageReviewer } from "./image-review";

export type PrefetchResult = { images: ReferenceImage[]; attempts: CommonsAttempt[]; durationMs: number; complete: true; reviewed: true; issue?: Verification["reference_issue"] };

function sameTarget(a: ReferenceGalleryInput, b: ReferenceGalleryInput): boolean {
  const names = (v: ReferenceGalleryInput) => [v.scientificName, v.verifiedQuery, v.inaturalist?.verified ? v.inaturalist.matched_name : ""].map(normalize).filter(Boolean);
  const an = names(a), bn = names(b);
  if (b.reusedIdentityQuery && an.includes(normalize(b.reusedIdentityQuery)) && bn.includes(normalize(b.reusedIdentityQuery))) return true;
  if (an.length && bn.length && !an.some(name => bn.includes(name))) return false;
  const ac = normalize(a.commonName), bc = normalize(b.commonName);
  // A Latin placeholder can become the verified ordinary common name without
  // changing subjects; a newly specified breed/cultivar still needs its own review.
  if (an.includes(ac) && b.inaturalist?.verified && normalize(b.inaturalist.preferred_common_name) === bc && an.some(name => bn.includes(name))) return true;
  return Boolean(ac && ac === bc) || Boolean(!ac || !bc) && an.some(name => bn.includes(name));
}

/** Owns Commons search, actual visual review, and at most one supplemental search/review. */
export class ReferenceGalleryPrefetch {
  private active?: { input: ReferenceGalleryInput; result: Promise<PrefetchResult | undefined>; cancel: (reason: string) => void };
  private starts = 0;
  usage: TokenUsage;

  constructor(private options: { fetchImpl: typeof fetch; signals: Array<AbortSignal | undefined>; collector?: TraceCollector;
    reviewer?: ImageReviewer; maxStarts?: number; timeoutMs?: number; deadlineMs?: number; contextWindow?: number }) {
    this.usage = createEmptyUsage(options.contextWindow);
  }
  addUsage(usage: TokenUsage): void { this.usage = addTokenUsage(this.usage, usage); }

  start(input: ReferenceGalleryInput): boolean {
    if (this.active && sameTarget(this.active.input, input)) return true;
    this.cancel("识别对象变化，停止旧对象图片分支。");
    const plan = referenceGallerySearchPlan(input);
    const remaining = (this.options.deadlineMs ?? Infinity) - Date.now();
    if (!plan.queries.length || this.starts >= (this.options.maxStarts ?? 2) || remaining <= 0 || this.options.signals.some(signal => signal?.aborted)) return false;
    this.starts++;
    const started = Date.now(), controller = new AbortController();
    const accepted: ReferenceImage[] = [], attempts: CommonsAttempt[] = [], tried: ReferenceImage[] = [];
    let stopped = false, ended = false;
    let resolveStop!: (value: PrefetchResult | undefined) => void;
    const stopResult = new Promise<PrefetchResult | undefined>(resolve => { resolveStop = resolve; });
    let issue: PrefetchResult["issue"] = "search_failed";
    const snapshot = (): PrefetchResult => ({
      images: uniqueReferenceImages(accepted), attempts: [...attempts],
      durationMs: Date.now() - started, complete: true, reviewed: true,
      ...(!accepted.length && { issue }),
    });
    const span = this.options.collector?.startSpan({ name: "tool.commons_images_prefetch", kind: "tool",
      input: { scientific_name: input.scientificName, common_name: input.commonName, queries: plan.queries, target_count: 3, max_review_rounds: 2 },
      attributes: { initiator: "image_branch", independent_of_body: true, source: "wikimedia_commons" } });
    const cancel = (reason: string) => {
      if (ended || stopped) return;
      stopped = true; controller.abort(); resolveStop(undefined);
      span?.end({ status: "skipped", detail: reason });
    };
    const parentAbort = () => cancel("识别取消或运行预算耗尽，停止图片分支。");
    this.options.signals.forEach(signal => signal?.addEventListener("abort", parentAbort, { once: true }));
    const timer = setTimeout(() => {
      issue = "timeout";
      controller.abort();
      resolveStop(snapshot());
    }, Math.max(1, Math.min(this.options.timeoutMs ?? 30000, remaining)));
    const work = (async () => {
      let queries = plan.queries;
      for (let round = 1; round <= 2 && accepted.length < 3 && !controller.signal.aborted; round++) {
        const searchSpan = this.options.collector?.startSpan({ name: "tool.commons_search", kind: "tool",
          parentSpanId: span?.spanId, input: { queries, round, exclude_count: tried.length }, attributes: { source: "wikimedia_commons" } });
        // Close the span synchronously on cancellation. A pending backoff can settle after final_result.
        const closeSearch = () => searchSpan?.end({ status: "skipped", detail: "图片检索已停止。" });
        controller.signal.addEventListener("abort", closeSearch, { once: true });
        let raw: { images: ReferenceImage[]; attempts: CommonsAttempt[] };
        try {
          raw = round === 1 && input.preloadedCommons ? input.preloadedCommons
            : await searchCommonsImages(queries, 6,
              tried.flatMap(image => [image.url, ...(image.original_url ? [image.original_url] : [])]),
              this.options.fetchImpl, controller.signal, {
                category: plan.category,
                categoryOnly: attempts.some(attempt => attempt.code === "cirrussearch-too-busy-error"),
              });
          if (controller.signal.aborted) break;
          searchSpan?.end({ status: raw.images.length ? "ok" : "degraded", detail: `第 ${round} 批 Commons 候选检索完成。`, output: { images: raw.images.length, attempts: raw.attempts } });
        } catch (error) {
          if (controller.signal.aborted) break;
          searchSpan?.end({ status: "error", detail: "Commons 检索失败，保留已通过的图片，不影响正文。", errorCode: "COMMONS_SEARCH_FAILED" });
          throw error;
        } finally {
          controller.signal.removeEventListener("abort", closeSearch);
        }
        attempts.push(...raw.attempts);
        const seen = new Set(tried.map(referenceImageKey));
        const candidates = uniqueReferenceImages(raw.images.filter(image => image.source === "wikimedia_commons" && !seen.has(referenceImageKey(image))), 6);
        if (!candidates.length) {
          if (!tried.length && attempts.every(a => a.outcome === "not_found" || a.outcome === "found")) issue = "not_found";
          if (attempts.at(-1)?.outcome === "timeout") issue = "timeout";
          break;
        }
        issue = "review_failed";
        if (!this.options.reviewer) break;
        tried.push(...candidates);
        const batch = candidates.map((image, i) => ({ id: `r${round}_${i + 1}`, image }));
        const review = await this.options.reviewer(input, batch, controller.signal, round);
        if (controller.signal.aborted) break;
        if (review.loadFailed) issue = "load_failed";
        else if (review.decisions.length) issue = "no_match";
        const counts = new Map<string, number>();
        review.decisions.forEach(item => counts.set(item.id, (counts.get(item.id) ?? 0) + 1));
        for (const decision of review.decisions) {
          const candidate = batch.find(item => item.id === decision.id);
          if (candidate && decision.verdict === "suitable" && counts.get(decision.id) === 1 &&
              !accepted.some(image => referenceImageKey(image) === referenceImageKey(candidate.image))) {
            const preview = review.previews?.get(candidate.id);
            accepted.push(preview ? { ...candidate.image, preview_data_url: preview } : candidate.image);
          }
          if (accepted.length >= 3) break;
        }
        queries = [...new Set(review.retryQueries.filter(query => query.trim() && query.length <= 120 && !/https?:|[\r\n]/i.test(query)))].slice(0, 3);
        if (!queries.length) queries = plan.queries;
      }
      return snapshot();
    })().catch(() => snapshot());
    const result = Promise.race([work, stopResult]).then(value => {
      if (stopped || !value) return undefined;
      span?.end({ status: value.images.length === 3 ? "ok" : "degraded",
        detail: `Commons 图片分支完成：${value.images.length} 张通过视觉审核；仅保留已通过图片，不足不凑图，不重写正文。`,
        output: { approved_images: value.images.length, attempts: value.attempts, issue: value.issue, reviewed: true, source: "wikimedia_commons" } });
      return value;
    }).finally(() => {
      ended = true; clearTimeout(timer);
      this.options.signals.forEach(signal => signal?.removeEventListener("abort", parentAbort));
    });
    this.active = { input, result, cancel };
    return true;
  }

  async take(input: ReferenceGalleryInput): Promise<PrefetchResult | undefined> {
    if (!this.active || !sameTarget(this.active.input, input)) this.start(input);
    if (!this.active || !sameTarget(this.active.input, input)) return undefined;
    const result = await this.active.result;
    return this.options.signals.some(signal => signal?.aborted) ? undefined : result;
  }
  cancel(reason = "识别结束，清理后台图片任务。"): void { this.active?.cancel(reason); this.active = undefined; }
}
