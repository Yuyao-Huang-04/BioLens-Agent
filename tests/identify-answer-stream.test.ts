import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { IdentifyAnswerStream } from "../lib/harness/identify-answer-stream";
import { finalizationCheckKey, planIdentifyFinalization } from "../lib/harness/identify-finalization";
import { extractThoughtAndAnswer, generateModelTurn } from "../lib/harness/model-client";
import { createEmptyEvidenceBag, type ToolContext } from "../lib/harness/types";

const SCI = "Panthera uncia";
const header = '{"status":"identified","identification":{"category":"animal","common_name":"雪豹","scientific_name":"Panthera uncia","confidence":0.95,';
const tail = '"animal_appearance":"厚密灰白毛皮"},"reply_markdown":"定稿","clarification_questions":[]}';
function context(ready = true): ToolContext {
  const ctx: ToolContext = { profile: "identify", loadedSkills: new Map([["animal", { id: "animal", title: "动物" }]]),
    catalog: [{ id: "animal", title: "动物", description: "动物规范" }], maxSkills: 4,
    evidence: createEmptyEvidenceBag(), fetchImpl: async () => { throw new Error("No network calls in stream guard"); } };
  if (ready) {
    ctx.evidence.inaturalist.push({ query: SCI, coordsUsed: false, durationMs: 1,
      result: { verified: true, cached: false, matched_name: SCI, taxon_id: 1 } });
    ctx.evidence.conservation.push({ scientificName: SCI, category: "animal", usedVerifiedInat: true, durationMs: 1 });
    ctx.evidence.wikipedia.push({ plan: { query_zh: "雪豹", query_en: SCI, preferred_language: "zh" },
      reason: "已尝试百科参考", preferWikipediaReference: false, durationMs: 1,
      result: { found: false, reason: "not_found", query: SCI, language: "zh", cached: false, attempts: [] } });
  }
  return ctx;
}
function stream(ctx = context(), attemptedChecks = new Set<string>(), canCompleteEvidence = true) {
  const chunks: string[] = [];
  const gate = new IdentifyAnswerStream({ ctx, attemptedChecks, canCompleteEvidence: () => canCompleteEvidence, emit: delta => chunks.push(delta) });
  return { gate, chunks };
}

describe("identify report stream visibility", () => {
  it("releases verified header-first output while its body is still being generated", () => {
    const { gate, chunks } = stream();
    gate.push(header);
    assert.equal(chunks.join(""), header);
    gate.push(tail.slice(0, 20));
    assert.equal(chunks.join(""), header + tail.slice(0, 20));
    gate.push(tail.slice(20));
    gate.accept();
    assert.equal(chunks.join(""), header + tail);
  });

  it("does not expose a premature full draft with missing Skill, taxonomy or protection evidence", () => {
    const missingInat = context(); missingInat.evidence.inaturalist = [];
    const missingProtection = context(); missingProtection.evidence.conservation = [];
    const missingSkill = context(); missingSkill.loadedSkills.clear();
    const missingWiki = context(); missingWiki.evidence.wikipedia = [];
    for (const ctx of [missingInat, missingProtection, missingSkill, missingWiki]) {
      const { gate, chunks } = stream(ctx);
      gate.push(header); gate.push(tail); gate.discard();
      assert.equal(chunks.length, 0);
      assert.equal(gate.hasPublished, false);
    }
  });

  it("withholds a changed scientific candidate despite the same common name", () => {
    const { gate, chunks } = stream();
    gate.push(header.replace(SCI, "Panthera pardus") + tail);
    assert.equal(chunks.length, 0);
  });

  it("does not unlock on a partial confidence number or escaped fake header text", () => {
    const { gate, chunks } = stream(context(false));
    const prefix = header.replace(/0\.95,$/, "0.");
    gate.push(prefix);
    assert.equal(chunks.length, 0);
    gate.push("95," + tail);
    assert.equal(chunks.length, 0, "a completed high confidence still requires evidence");
    const other = stream();
    const quoted = JSON.stringify({ reply_markdown: header });
    other.gate.push(quoted);
    assert.equal(other.chunks.length, 0, "quoted keys cannot masquerade as actual candidate fields");
  });

  it("accepts legacy body-first output and final budget-limited answers without losing or duplicating chunks", () => {
    const { gate, chunks } = stream();
    const a = '{"reply_markdown":"正文先返回",';
    gate.push(a);
    assert.equal(chunks.length, 0);
    gate.push((header + tail).slice(1));
    gate.accept();
    assert.equal(chunks.join(""), a + (header + tail).slice(1));
    const limited = stream(context(false), new Set(), false);
    limited.gate.push(header); limited.gate.push(tail); limited.gate.accept();
    assert.equal(limited.chunks.join(""), header + tail);
  });

  it("keeps clarification/non-organism output live and accepts checks already attempted by the runner", () => {
    for (const status of ["needs_more_info", "not_organism"]) {
      const { gate, chunks } = stream(context(false));
      gate.push(`{"status":"${status}","reply_markdown":"请补拍`);
      assert.equal(chunks.length, 1);
    }
    const ctx = context(false);
    const checks = new Set(planIdentifyFinalization(header + tail, ctx)!.calls.map(finalizationCheckKey));
    const { gate, chunks } = stream(ctx, checks);
    gate.push(header);
    assert.equal(chunks.length, 1);
  });
});

const chunk = (text: string): GenerateContentResponse => ({ candidates: [{ content: { role: "model", parts: [{ text }] } }] } as GenerateContentResponse);
const transientFailure = () => Object.assign(new Error("Temporary upstream failure"), { status: 503 });

describe("identify streamed network retries", () => {
  it("clears an unpublished failed attempt before retrying, while keeping the successful report live", async () => {
    const { gate, chunks } = stream();
    let attempts = 0;
    const ai = { models: { generateContentStream: async () => {
      const attempt = ++attempts;
      return (async function* () {
        if (attempt === 1) { yield chunk('{"status":"identi'); throw transientFailure(); }
        yield chunk(header);
        assert.equal(chunks.join(""), header, "the next yield runs before the model response is complete");
        yield chunk(tail);
      })();
    } } } as unknown as GoogleGenAI;
    const result = await generateModelTurn({ ai, request: { model: "test", contents: [] }, stream: true, emitAnswerDelta: true,
      retryDelaysMs: [0], onAttemptStart: () => gate.resetAttempt(), canRetry: () => !gate.hasPublished, onAnswerDelta: delta => gate.push(delta) });
    gate.accept();
    assert.equal(attempts, 2);
    assert.equal(chunks.join(""), header + tail);
    assert.equal(extractThoughtAndAnswer(result).answerText, header + tail);
  });

  it("does not silently restart a report already visible to the user after a mid-stream failure", async () => {
    const { gate, chunks } = stream();
    let attempts = 0;
    const ai = { models: { generateContentStream: async () => {
      attempts++;
      return (async function* () { yield chunk(header); throw transientFailure(); })();
    } } } as unknown as GoogleGenAI;
    await assert.rejects(generateModelTurn({ ai, request: { model: "test", contents: [] }, stream: true, emitAnswerDelta: true,
      retryDelaysMs: [0], onAttemptStart: () => gate.resetAttempt(), canRetry: () => !gate.hasPublished, onAnswerDelta: delta => gate.push(delta) }), /Temporary upstream failure/);
    assert.equal(attempts, 1);
    assert.equal(chunks.join(""), header);
  });
});
