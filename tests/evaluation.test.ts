import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dataset, imageFor, withRegressions } from "../evals/dataset";
import { executeTrial } from "../evals/runner";
import { grade } from "../evals/grade";
import { compare, aggregate } from "../evals/analytics";
import { report } from "../evals/report";
import type { Result } from "../evals/schema";
import { experimentScope } from "../lib/harness/experiment";
import { resolveModelIdentity } from "../lib/harness/identity";
import { createEmptyEvidenceBag } from "../lib/harness/types";
import { buildIdentifyPromptText } from "../lib/genai";
import type { ModelRequest } from "./helpers/commons-fixtures";

const cases = dataset();
const get = (id: string) => cases.find((c) => c.id === id)!;
describe("BioLens evaluation", () => {
  it("rechecks same-genus switches and withholds simulated verification prose from SSE", async () => {
    const all = withRegressions(cases);
    for (const id of ["fault-same-genus", "fault-unverified-prose"]) {
      const c = all.find(item => item.id === id)!;
      const trial = await executeTrial(c, "offline", "F");
      const result = grade(c, trial, "offline", "F");
      assert.ok(result.pass, result.failures.join(", "));
      if (id === "fault-same-genus") {
        assert.ok(trial.requests.some(r => r.endsWith("Acer rubrum")));
        assert.ok(trial.requests.some(r => r.endsWith("Acer saccharum")));
        trial.output!.reply_markdown = "本次没有生成任何物种报告。";
        assert.ok(grade(c, trial, "offline", "F").failures.includes("Outcome/report-body"));
      } else {
        assert.deepEqual(trial.published, []);
        assert.doesNotMatch(result.answer, /系统核验结果补证/);
      }
    }
  });
  it("counts a rate limit as a failed task without inventing an identification error", async () => {
    const c = get("photo-382797550");
    const trial = await executeTrial(c, "offline", "F");
    const r = grade(c, { ...trial, output: undefined, error: "RATE_LIMITED" }, "hybrid", "F");
    assert.equal(r.metrics.taskSuccess, 0);
    assert.equal(r.metrics.speciesCorrect, 0);
    assert.ok(r.failures.includes("External/RATE_LIMITED"));
    assert.ok(!r.failures.includes("Model/species"));
  });
  it("checks all photo hashes and separates observations across development and test", () => {
    assert.equal(cases.length, 120);
    const byImage = new Map<string, string>();
    for (const c of cases)
      if (c.image) {
        assert.ok(imageFor(c).data.length > 1000);
        if (c.split === "regression") continue;
        assert.equal(byImage.get(c.image) ?? c.split, c.split);
        byImage.set(c.image, c.split);
      }
    assert.equal(byImage.size, 60);
    assert.equal(cases.filter((c) => !c.offlineOnly).length, 85);
  });
  it("prevents unsupported transfers between genera while accepting an API-confirmed rename", () => {
    const evidence = createEmptyEvidenceBag();
    const query = "Helianthus annuus";
    const result = {
      verified: true as const,
      taxon_id: 7,
      matched_name: query,
      rank: "species",
      cached: false,
    };
    evidence.inaturalist.push({ query, categoryHint: "plant", coordsUsed: false, durationMs: 1, result });
    const target = {
      category: "plant" as const,
      scientific_name: "Ginkgo biloba",
      common_name: "银杏",
      evidence_reuse: { query, taxon_id: 7, reason: "误用旧证据" },
    };
    assert.equal(resolveModelIdentity(target, evidence), undefined);
    result.matched_name = "Testus synonymus";
    assert.equal(
      resolveModelIdentity({ ...target, scientific_name: result.matched_name }, evidence)?.taxonId,
      7,
    );
  });
  it("routes through actual SSE and never releases a discarded draft", async () => {
    const c = get("fault-false-alias");
    const original = globalThis.fetch;
    const t = await executeTrial(c, "offline", "F");
    assert.equal(globalThis.fetch, original);
    assert.equal(experimentScope.getStore(), undefined);
    assert.deepEqual(
      t.snapshots.map((d) => d.draft),
      [true, false],
    );
    assert.deepEqual(t.published, [t.snapshots[1].round]);
    assert.ok(t.requests.some((r) => r.endsWith("Ginkgo biloba")));
    assert.ok(grade(c, t, "offline", "F").pass);
    assert.equal(grade(c, t, "offline", "F").metrics.speciesCorrect, null);
    t.published.push(t.snapshots[0].round);
    assert.ok(grade(c, t, "offline", "F").failures.includes("Repair/draft-leak"));
  });
  it("restricts fault scripts and isolates ablations from subsequent calls", async () => {
    const c = get("fault-premature");
    await assert.rejects(executeTrial(c, "live", "F"));
    const a = await executeTrial(c, "offline", "A");
    assert.equal(a.requests.length, 0);
    assert.equal(a.modelCalls, 1);
    assert.equal(grade(c, a, "offline", "A").pass, false);
    assert.match(buildIdentifyPromptText({ imageCount: 1 }), /read_skill/);
    const f = await executeTrial(c, "offline", "F");
    assert.equal(grade(c, f, "offline", "F").metrics.evidenceRepair, 1);
  });
  it("does not route hybrid tools to real services or leak labels to initial prompts", async () => {
    const original = globalThis.fetch;
    const key = process.env.GEMINI_API_KEY;
    const c = cases[0];
    try {
      process.env.GEMINI_API_KEY = "unit-test-key";
      let requests = 0;
      let external = 0;
      globalThis.fetch = async (input, init) => {
        if (new URL(String(input)).hostname !== "generativelanguage.googleapis.com") {
          external++;
          return Response.json({}, { status: 503 });
        }
        const body = JSON.parse(String(init?.body)) as ModelRequest;
        const name = "Ginkgo biloba";
        const textParts = body.contents.flatMap((c) => c.parts.map((p) => p.text)).join("");
        if (!requests) assert.ok(!textParts.includes(name));
        const parts =
          requests++ === 0
            ? [
                { functionCall: { name: "read_skill", args: { skill_id: "plant", reason: "分类" } } },
                {
                  functionCall: {
                    name: "verify_inaturalist",
                    args: { query: name, category_hint: "plant", reason: "确认" },
                  },
                },
              ]
            : [
                {
                  text: JSON.stringify({
                    status: "identified",
                    identification: {
                      category: "plant",
                      scientific_name: name,
                      common_name: name,
                      confidence: 0.95,
                    },
                    reply_markdown: "观察",
                    clarification_questions: [],
                  }),
                },
              ];
        return new Response(
          "data: " +
            JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }) +
            "\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      };
      for (const mode of ["hybrid", "live"] as const) {
        requests = 0;
        external = 0;
        const t = await executeTrial(c, mode, "F");
        assert.equal(t.error, undefined);
        assert.equal(requests, 2);
        assert.equal(external > 0, mode === "live");
        assert.ok(t.requests.some((r) => r.includes("inaturalist")));
        assert.equal(grade(c, t, mode, "F").metrics.speciesCorrect, 1);
        if (mode === "hybrid") assert.equal(grade(c, t, mode, "F").metrics.verifiedTaxon, 1);
      }
    } finally {
      globalThis.fetch = original;
      if (key === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = key;
    }
  });
  it("preserves denominators, identifies regressions, and escapes report content", () => {
    const make = (id: string, pass: boolean, repeat = 1): Result => ({
      id,
      suite: "chat",
      variant: "F",
      repeat,
      hash: "h",
      split: "test",
      mode: "offline",
      pass,
      failures: pass ? [] : ["Model/species"],
      metrics: { taskSuccess: +pass, latencyMs: 10, speciesCorrect: null },
      trace: "traces/a.json",
      answer: "<script>bad()</script>",
    });
    const a = [make("one", true), make("two", false), make("two", false, 2)];
    const b = [make("one", false), make("two", true), make("two", true, 2)];
    const d = compare(a, b);
    assert.equal(d.changes.taskSuccess.delta, 0);
    assert.equal(d.changes.taskSuccess.n, 2);
    assert.deepEqual(d.regressions, ["one"]);
    assert.throws(() => compare(a, [{ ...b[0], hash: "changed" }]));
    assert.equal(aggregate(a).groups.F.stats.speciesCorrect, undefined);
    assert.ok(!report("sample", a).includes("<script>bad()"));
  });
});
