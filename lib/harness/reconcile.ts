import { buildAnimalConservation } from "../animal-conservation";
import { buildFungiConservation } from "../fungi-profile";
import {
  type INaturalistVerifyResult,
  verifyWithINaturalist,
} from "../inaturalist";
import {
  buildPlantConservation,
  lookupNationalProtection,
} from "../plant-conservation";
import type { ReferenceGalleryInput } from "../reference-gallery";
import { appendRiskNotes } from "../safe-json";
import { isINaturalistScientificName } from "../scientific-name";
import { resolveModelIdentity, type IdentityTarget } from "./identity";
import type {
  AgentIdentifyResponse,
  AnimalConservation,
  PipelineTraceStep,
  PlantConservation,
} from "../schema";
import {
  isDomesticatedSpecies,
  type WikipediaLookupResult,
} from "../wikipedia";
import type { AgentEventListener } from "./events";
import { findMatchingInLoopInaturalist, findReusableInLoopConservation, normalizeEvidenceQuery as normalizeQuery } from "./evidence";
import type { ReferenceGalleryPrefetch } from "./gallery-prefetch";
import type { TraceCollector } from "./trace";
import { createAbortedError, GenAIServiceError } from "./model-client";
import type {
  AgentEvidenceBag,
} from "./types";

type ParsedIdentifyPayload = Omit<
  AgentIdentifyResponse,
  "pipeline_trace" | "thinking_summary"
>;

/**
 * Reconcile closed-loop tool evidence gathered during `runAgentLoop` with deterministic
 * safety & verification invariants.
 * - Primary path: reuse in-loop iNaturalist, conservation, Wikipedia & Commons results
 *   directly (zero redundant API calls and zero extra LLM decision calls).
 * - Safety-net backfill: deterministically populate missing authoritative checks when the
 *   model revised its species on the final turn or skipped external verification tools.
 */
export async function reconcileIdentifyEvidence(params: {
  payload: ParsedIdentifyPayload;
  evidence: AgentEvidenceBag;
  coords?: { lat: number; lng: number };
  userNote?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  traceCollector?: TraceCollector;
  onEvent?: AgentEventListener;
  modelId?: string;
  galleryPrefetch?: ReferenceGalleryPrefetch;
}): Promise<{
  payload: ParsedIdentifyPayload;
  trace: PipelineTraceStep[];
}> {
  let payload = params.payload;
  const trace: PipelineTraceStep[] = [];
  const fetchImpl = params.fetchImpl ?? fetch;
  const collector = params.traceCollector;
  const onEvent = params.onEvent;

  const sciName = payload.identification?.scientific_name?.trim() ?? "";
  const commonName = payload.identification?.common_name?.trim() ?? "";
  const inatQuery = sciName;

  if (
    payload.degraded ||
    payload.status !== "identified" ||
    !payload.identification ||
    (!sciName && !commonName)
  ) {
    if (payload.identification) payload = { ...payload, identification: { ...payload.identification,
      verification: { ...payload.identification.verification, source: "unverified", taxon_id: undefined,
        wikipedia_url: undefined, conservation_status: undefined,
        reference_images: [], reference_image_url: undefined, reference_issue: undefined,
        reference_source: undefined, reference_title: undefined } } };
    trace.push({
      step: "inaturalist_verify",
      status: "skipped",
      duration_ms: 0,
      detail: payload.degraded
        ? "结构化解析已降级，跳过外部核验。"
        : payload.status !== "identified"
          ? `当前状态为 ${payload.status}，跳过权威库核验。`
          : "缺少可查询名称，跳过权威库核验。",
    });
    for (const step of ["wikipedia_decide", "wikipedia_enrich", "commons_images"]) {
      trace.push({
        step,
        status: "skipped",
        duration_ms: 0,
        detail: "当前未形成可用的识别结论，跳过 Wikipedia 决策与补全。",
      });
    }
    return { payload, trace };
  }

  // 1. iNaturalist: reuse matching in-loop evidence or deterministically backfill.
  const identityTarget: IdentityTarget | undefined = ["plant", "animal", "insect", "fungi"].includes(payload.identification.category)
    ? { scientific_name: sciName, common_name: commonName, category: payload.identification.category as IdentityTarget["category"] } : undefined;
  const reusedInat = findMatchingInLoopInaturalist(
    params.evidence,
    sciName,
    identityTarget,
  );
  const modelIdentity = identityTarget ? resolveModelIdentity(identityTarget, params.evidence) : undefined;
  let inat: INaturalistVerifyResult;
  let inatDuration = 0;

  if (!isINaturalistScientificName(inatQuery)) {
    inat = { verified: false, reason: inatQuery ? "invalid_scientific_name" : "empty_name" };
  } else if (reusedInat) {
    inat = reusedInat.result;
    inatDuration = reusedInat.durationMs;
  } else {
    const tInat = Date.now();
    const backfillSpan = collector?.startSpan({
      name: "tool.inaturalist_reconcile",
      kind: "tool",
      input: { query: inatQuery, coords: params.coords ?? null },
      attributes: {
        backfill: true,
        species_switched: params.evidence.inaturalist.length > 0,
      },
    });
    const onAbort = () => {
      const reason = params.signal?.reason;
      const error = reason instanceof GenAIServiceError ? reason : createAbortedError();
      backfillSpan?.end({ status: "error", detail: error.userMessage, errorCode: error.code });
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      inat = await verifyWithINaturalist(
        inatQuery, params.coords, fetchImpl,
        identityTarget ? 8000 : undefined, params.signal,
      );
    } finally {
      params.signal?.removeEventListener("abort", onAbort);
    }
    params.signal?.throwIfAborted();
    inatDuration = Date.now() - tInat;
    const endedSpan = backfillSpan?.end({
      status: inat.verified ? "ok" : "degraded",
      detail: inat.verified
        ? `对账补全 iNaturalist Taxon #${inat.taxon_id}（${inat.matched_name}）`
        : `对账查询 iNaturalist 未命中或超时（${inat.reason}）`,
      cacheHit: inat.verified ? inat.cached : undefined,
      output: inat.verified
        ? {
            verified: true,
            taxon_id: inat.taxon_id,
            matched_name: inat.matched_name,
            rank: inat.rank ?? null,
            local_observations_count: inat.local_observations_count ?? null,
          }
        : { verified: false, reason: inat.reason },
    });

    if (params.evidence.inaturalist.length > 0 && collector && endedSpan) {
      const repairSpan = collector.recordSpan({
        name: "repair.species_switch_reconcile",
        kind: "repair",
        status: inat.verified ? "ok" : "degraded",
        durationMs: inatDuration,
        detail: `检测到模型末轮改判为「${inatQuery}」，已丢弃旧候选查库结果并重新完成权威分类与保护名录对账。`,
        input: {
          previous_queries: params.evidence.inaturalist.map((e) => e.query),
          final_query: inatQuery,
        },
        output: { verified: inat.verified },
      });
      onEvent?.({
        type: "self_repair",
        trace_id: collector.traceId,
        span_id: repairSpan.span_id,
        parent_span_id: repairSpan.parent_span_id,
        stage: "species_switch_reconcile",
        reason: "模型末轮改判物种后自动触发权威查库对账",
        status: inat.verified ? "ok" : "degraded",
        duration_ms: inatDuration,
        detail: repairSpan.detail,
      });
    }
  }

  if (inat.verified && inat.taxonomy) {
    payload.identification = {
      ...payload.identification,
      taxonomy: inat.taxonomy,
    };
  }


  const domesticated = isDomesticatedSpecies(sciName) || (inat.verified && isDomesticatedSpecies(inat.matched_name));
  // 2. Wikipedia & Reference Gallery:
  //    - Guard against stale wiki/commons evidence if the model switched species
  //      after an earlier in-loop check. The finalization guard may already have verified
  //      the new candidate, so validate each source against final names independently.
  const finalTargets = [
    normalizeQuery(sciName),
    normalizeQuery(commonName),
    ...(modelIdentity ? [normalizeQuery(modelIdentity.query)] : []),
  ].filter(Boolean);
  const matchesFinalSpecies = (candidates: string[]) =>
    candidates.some((c) => {
      const norm = normalizeQuery(c);
      return (
        norm.length > 0 &&
        finalTargets.some((t) => norm.includes(t) || t.includes(norm))
      );
    });

  const lastWiki = params.evidence.wikipedia.at(-1);
  const inLoopWiki =
    lastWiki &&
    matchesFinalSpecies([lastWiki.plan.query_zh, lastWiki.plan.query_en])
      ? lastWiki
      : undefined;

  const lastCommons = params.evidence.commons.at(-1);
  const inLoopCommons =
    lastCommons &&
    (matchesFinalSpecies(lastCommons.queries) || Boolean(inLoopWiki && lastCommons.queries.some((query) =>
      [inLoopWiki.plan.query_zh, inLoopWiki.plan.query_en].some((name) => normalizeQuery(query) === normalizeQuery(name)),
    )))
      ? lastCommons
      : undefined;

  // Text evidence has already returned inside the loop. No post-prose Wikipedia
  // model decision, and no upstream API photo can enter the final gallery.
  const wikiDecision = inLoopWiki ? {
    action: "lookup_wikipedia", ...inLoopWiki.plan, reason: inLoopWiki.reason,
    prefer_wikipedia_reference: false,
  } : null;
  const decidedInLoop = Boolean(inLoopWiki);
  const wikiSkipDetail = "未取得对应百科参考，保留已有正文及核验结果，不因图片触发正文重写。";
  const galleryInput: ReferenceGalleryInput = {
    ...(modelIdentity ? { reusedIdentityQuery: modelIdentity.query } : {}),
    verifiedQuery: reusedInat?.query, scientificName: sciName, commonName,
    keyVisualFeatures: payload.identification.key_visual_features,
    inaturalist: inat, wikipedia: inLoopWiki?.result ?? null, wikipediaPlan: inLoopWiki?.plan,
    preloadedCommons: inLoopCommons?.result, signal: params.signal,
  };
  const prefetchedCommons = await params.galleryPrefetch?.take(galleryInput);
  params.signal?.throwIfAborted();
  const gallery = {
    wikipedia: inLoopWiki?.result ?? null,
    images: prefetchedCommons?.reviewed ? prefetchedCommons.images : [],
    commons: { images: prefetchedCommons?.reviewed ? prefetchedCommons.images : [], attempts: prefetchedCommons?.attempts ?? [] },
  };

  // 3. Conservation checks: reuse consistent in-loop evidence or backfill deterministically.
  // A taxon ID can confirm a synonym, while a local listing or assessment
  // may still be indexed only by the final scientific name.
  const sameAssessment = (name: string) => !modelIdentity || normalizeQuery(name) === normalizeQuery(sciName);
  let plantConservation: PlantConservation | undefined;
  let animalConservation: AnimalConservation | undefined;
  let fungiConservation: PlantConservation | undefined;

  if (payload.identification.category === "plant") {
    const reused = findReusableInLoopConservation(
      params.evidence,
      sciName,
      "plant",
      inat,
      identityTarget,
    );
    if (reused?.plant && sameAssessment(reused.scientificName)) {
      plantConservation = reused.plant;
    } else {
      const tConservation = Date.now();
      const national = lookupNationalProtection(sciName);
      plantConservation = buildPlantConservation(sciName, national, inat);
      const selected = plantConservation.selected_tag;
      const durationMs = Date.now() - tConservation;
      const detail = `${plantConservation.lookup_notes?.join(" ") ?? ""} ${selected ? `本次选用“${selected.label}：${selected.value}”${plantConservation.protection && plantConservation.iucn ? "（两项均命中，随机选一项并保存）" : ""}。` : "未取得符合条件的命中，不添加保护或濒危标签。"}`;
      trace.push({
        step: "plant_conservation",
        status: "ok",
        duration_ms: durationMs,
        detail,
      });
      collector?.recordSpan({
        name: "tool.plant_conservation",
        kind: "tool",
        status: "ok",
        durationMs,
        detail,
        input: { scientific_name: sciName, category: "plant" },
        output: {
          protection: plantConservation.protection?.level ?? null,
          iucn: plantConservation.iucn?.level ?? null,
          selected_tag: selected ?? null,
        },
      });
    }
  }

  if (payload.identification.category === "fungi") {
    const reused = findReusableInLoopConservation(
      params.evidence,
      sciName,
      "fungi",
      inat,
      identityTarget,
    );
    if (reused?.fungi && sameAssessment(reused.scientificName)) {
      fungiConservation = reused.fungi;
    } else {
      const tConservation = Date.now();
      const national = lookupNationalProtection(sciName);
      fungiConservation = buildFungiConservation(sciName, national, inat);
      const selected = fungiConservation.selected_tag;
      const durationMs = Date.now() - tConservation;
      const detail = `${fungiConservation.lookup_notes?.join(" ") ?? ""} ${selected ? `本次选用“${selected.label}：${selected.value}”${fungiConservation.protection && fungiConservation.iucn ? "（两项均命中，随机选一项并保存）" : ""}。` : "未取得符合条件的命中，不添加保护或濒危标签。"}`;
      trace.push({
        step: "fungi_conservation",
        status: "ok",
        duration_ms: durationMs,
        detail,
      });
      collector?.recordSpan({
        name: "tool.fungi_conservation",
        kind: "tool",
        status: "ok",
        durationMs,
        detail,
        input: { scientific_name: sciName, category: "fungi" },
        output: {
          protection: fungiConservation.protection?.level ?? null,
          iucn: fungiConservation.iucn?.level ?? null,
          selected_tag: selected ?? null,
        },
      });
    }
  }

  if (["animal", "insect"].includes(payload.identification.category)) {
    const category = payload.identification.category as "animal" | "insect";
    const reused = findReusableInLoopConservation(
      params.evidence,
      sciName,
      category,
      inat,
      identityTarget,
    );
    if (reused?.animal && sameAssessment(reused.scientificName)) {
      animalConservation = reused.animal;
    } else {
      const tConservation = Date.now();
      animalConservation = buildAnimalConservation(sciName, inat);
      const selected = animalConservation.selected_tag;
      const durationMs = Date.now() - tConservation;
      const detail = `${animalConservation.lookup_notes?.join(" ") ?? ""} ${selected ? `本次选用“${selected.label}：${selected.value}”${animalConservation.protection && animalConservation.iucn ? "（两项均命中，随机选一项并保存）" : ""}。` : "未取得符合条件的命中，不添加保护或濒危标签。"}`;
      trace.push({
        step: `${category}_conservation`,
        status: "ok",
        duration_ms: durationMs,
        detail,
      });
      collector?.recordSpan({
        name: `tool.${category}_conservation`,
        kind: "tool",
        status: "ok",
        durationMs,
        detail,
        input: { scientific_name: sciName, category },
        output: {
          protection: animalConservation.protection?.level ?? null,
          iucn: animalConservation.iucn?.level ?? null,
          selected_tag: selected ?? null,
        },
      });
    }
  }

  // 4. Deterministic risk_notes guardrails & reconciliation traces.
  let riskNotes = payload.identification.risk_notes ?? "";

  if (inat.verified) {
    const isOtherProtected =
      !["plant", "animal", "insect", "fungi"].includes(
        payload.identification.category,
      ) &&
      (inat.threatened ||
        Boolean(
          inat.conservation_status &&
            /(CR|EN|VU|极危|濒危|易危)/i.test(inat.conservation_status),
        ));

    const hasExistingStatusNote =
      Boolean(
        inat.conservation_status && riskNotes.includes(inat.conservation_status),
      ) ||
      /(?:极危|濒危|易危|近危|受威胁|保护等级|保护物种|保护名录|国家[一二12]级)/.test(
        riskNotes,
      );

    if (isOtherProtected && !hasExistingStatusNote) {
      const note = `该物种在权威库中具有受威胁/保护等级（${inat.conservation_status ?? "受威胁"}），请勿采摘或惊扰。`;
      riskNotes = appendRiskNotes(riskNotes, note);
    }

    if (!reusedInat) {
      trace.push({
        step: "inaturalist_verify",
        status: "ok",
        duration_ms: inatDuration,
        detail: `查得 Taxon #${inat.taxon_id}：${inat.matched_name}${inat.rank ? `（${inat.rank}）` : ""}${inat.cached ? "（命中缓存）" : ""}${inat.taxonomy ? "；已采用 iNaturalist 分类链" : "；分类链暂不可用，分类保留模型结果"}${
          domesticated ? "（驯化物种级核验）" : ""
        }${
          typeof inat.local_observations_count === "number"
            ? `，附近100km观测 ${inat.local_observations_count} 条`
            : ""
        }。`,
      });
    }
  } else if (!reusedInat) {
    const noScientificName = inat.reason === "empty_name" || inat.reason === "invalid_scientific_name";
    trace.push({
      step: "inaturalist_verify",
      status: noScientificName ? "skipped" : "degraded",
      duration_ms: inatDuration,
      detail:
        noScientificName ? "缺少可靠拉丁学名，跳过 iNaturalist 核验，未使用中文名或俗名代查。" : inat.reason === "not_found"
          ? `iNaturalist 未检索到 "${inatQuery}"，已保留模型识别结果。`
          : "iNaturalist 接口超时或暂不可达，已优雅降级展示模型识别结果。",
    });
  }

  if (
    plantConservation?.protection &&
    !riskNotes.includes(plantConservation.protection.level)
  ) {
    const note = `该物种列入国家重点保护野生植物名录（${plantConservation.protection.level}），请勿采挖野生植株；标签描述物种的野生保护归属，不能据此判断当前个体的来源。`;
    riskNotes = appendRiskNotes(riskNotes, note);
  }
  if (
    animalConservation?.protection &&
    !riskNotes.includes(animalConservation.protection.level)
  ) {
    const note = `该物种在政府公开名录中属于${animalConservation.protection.level}${animalConservation.protection.scope_note ? `（${animalConservation.protection.scope_note}）` : ""}；名录归属不能判断本图个体的野生来源，请勿惊扰或擅自捕捉野生个体。`;
    riskNotes = appendRiskNotes(riskNotes, note);
  }
  if (
    fungiConservation?.protection &&
    !riskNotes.includes(fungiConservation.protection.level)
  ) {
    const note = `该物种列入国家重点保护名录（${fungiConservation.protection.level}），请勿采挖野生子实体；标签描述物种的野生保护归属，不能据此判断当前个体的来源。`;
    riskNotes = appendRiskNotes(riskNotes, note);
  }

  trace.push({
    step: "wikipedia_decide",
    status: wikiDecision ? "ok" : "degraded",
    duration_ms: 0,
    detail:
      wikiDecision?.action === "lookup_wikipedia"
        ? `${decidedInLoop ? "同轮参考查询" : "参考查询"} lookup_wikipedia（优先${wikiDecision.preferred_language === "zh" ? "中文" : "英文"}；中文词：${wikiDecision.query_zh}；英文词：${wikiDecision.query_en}）：${wikiDecision.reason}`
        : wikiSkipDetail,
  });

  const wikiResult: WikipediaLookupResult | null = gallery.wikipedia;
  const wikiData = wikiResult && wikiResult.found ? wikiResult : null;

  const primaryImage = gallery.images[0];
  const referenceImageUrl = primaryImage?.url;
  const referenceSource = primaryImage?.source;
  const referenceTitle = primaryImage?.title;
  const wikipediaUrl =
    wikiData?.wikipedia_url ?? (inat.verified ? inat.wikipedia_url : undefined);

  payload = {
    ...payload,
    identification: {
      ...payload.identification,
      risk_notes: riskNotes,
      verification: {
        source: inat.verified ? "inaturalist" : "unverified",
        taxon_id: inat.verified ? inat.taxon_id : undefined,
        reference_image_url: referenceImageUrl,
        reference_source: referenceSource,
        reference_title: referenceTitle,
        reference_images: gallery.images,
        reference_issue: prefetchedCommons?.issue,
        wikipedia_url: wikipediaUrl,
        conservation_status: inat.verified ? inat.conservation_status : undefined,
        plant_conservation: plantConservation,
        animal_conservation:
          payload.identification.category === "animal"
            ? animalConservation
            : undefined,
        insect_conservation:
          payload.identification.category === "insect"
            ? animalConservation
            : undefined,
        fungi_conservation: fungiConservation,
        local_observations_count: inat.verified
          ? inat.local_observations_count
          : undefined,
      },
    },
  };

  if (!wikiResult) trace.push({ step: "wikipedia_enrich", status: "skipped", duration_ms: 0, detail: wikiSkipDetail });

  {
    const commonsDetail = `${prefetchedCommons ? "消费独立图片分支的审核结果（可与正文生成并发）。" : ""}${gallery.commons.attempts.map((attempt) => `「${attempt.query}」${attempt.outcome}${attempt.cached ? "（缓存）" : ""}`).join("；")}。仅展示通过实际视觉审核的 Commons 照片，共 ${gallery.images.length} 张；不足不凑图，不重写正文。`;
    trace.push({
      step: "commons_images",
      status: gallery.images.length === 3 ? "ok" : "degraded",
      duration_ms: prefetchedCommons?.durationMs ?? 0,
      detail: commonsDetail,
    });
    if (!prefetchedCommons) collector?.recordSpan({
      name: "tool.commons_images",
      kind: "tool",
      status: gallery.images.length === 3 ? "ok" : "degraded",
      durationMs: 0,
      detail: commonsDetail,
      cacheHit: gallery.commons.attempts.some((a) => a.cached),
      output: {
        total_images: gallery.images.length,
        sources: gallery.images.map((i) => i.source),
      },
    });
  }

  return { payload, trace };
}
