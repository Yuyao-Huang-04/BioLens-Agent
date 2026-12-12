import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdentifyResultView } from "../components/IdentifyResultView";
import { buildChatContents, buildIdentifyPromptText } from "../lib/genai";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { appendRiskNotes, enforceSafetyAndConfidenceRules, safeParseIdentifyAnswer } from "../lib/safe-json";
import { ChatIdentificationContextSchema, IdentificationSchema, type AgentIdentifyResponse } from "../lib/schema";

describe("concrete precautions without a generic safety rating", () => {
  it("discards retired rating fields instead of inferring that the specimen is safe", () => {
    const parsed = safeParseIdentifyAnswer(JSON.stringify({
      status: "identified", reply_markdown: "识别报告", identification: {
        category: "animal", common_name: "家犬", confidence: 0.98,
        safety_alert: { level: "safe", tags: ["常规安全"], summary: "旧评级说明" },
      },
    })).parsed;
    assert.equal(parsed.identification?.risk_notes, "");
    assert.equal("safety_alert" in parsed.identification!, false);
  });

  it("does not render or export old rating badges from saved records", () => {
    for (const level of ["safe", "caution", "danger"]) {
      const legacy = { ...IdentificationSchema.parse({ category: "animal", common_name: "家犬", confidence: 0.98 }),
        safety_alert: { level, tags: ["旧评级标签"], summary: "旧评级说明" } };
      const result: AgentIdentifyResponse = {
        status: "identified", reply_markdown: "原来的报告正文", clarification_questions: [],
        identification: legacy, pipeline_trace: [],
      };
      const html = renderToStaticMarkup(createElement(IdentifyResultView, {
        result, isIdentifying: false, errorMessage: null, isSaved: true,
        onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {},
      }));
      const exported = exportFieldGuideMarkdown({ id: "legacy", createdAt: "2026-12-05", updatedAt: "2026-12-05",
        thumbnails: [], result, chatHistory: [], favorite: false });
      for (const label of ["常规安全", "高危安全预警", "谨慎辨识提示", "安全评级", "旧评级标签", "旧评级说明"]) {
        assert.ok(!html.includes(label));
        assert.ok(!exported.includes(label));
      }
      assert.ok(html.includes("原来的报告正文"));
    }
  });

  it("keeps concrete precautions in exports and follow-up context without a grade", () => {
    const notes = "避免让家中猫狗啃咬该植物的叶片。";
    const result: AgentIdentifyResponse = { status: "identified", reply_markdown: "报告正文", clarification_questions: [],
      pipeline_trace: [], identification: IdentificationSchema.parse({ category: "plant", risk_notes: notes }) };
    const exported = exportFieldGuideMarkdown({ id: "notes", createdAt: "2026-12-05", updatedAt: "2026-12-05",
      thumbnails: [], result, chatHistory: [], favorite: false });
    const { personaPreamble } = buildChatContents({ messages: [{ role: "user", content: "怎么接触它？" }],
      identificationContext: ChatIdentificationContextSchema.parse(result) });
    assert.ok(exported.includes(notes));
    assert.ok(personaPreamble.includes(notes));
    assert.ok(!exported.includes("安全评级"));
    assert.ok(!personaPreamble.includes("安全等级"));
    const prompt = buildIdentifyPromptText({ imageCount: 1 });
    assert.ok(prompt.includes("risk_notes"));
    assert.ok(!prompt.includes("safety_alert"));
    assert.ok(!prompt.includes("safe/caution/danger"));
  });

  it("retains fungi precautions through clarification and appends new notes without duplication", () => {
    const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "需要补拍菌褶。",
      identification: { category: "fungi", common_name: "待定真菌", confidence: 0.4 } }));
    const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
    assert.equal(guarded.status, "needs_more_info");
    assert.ok(guarded.reply_markdown.includes("无法作为可食用依据"));
    assert.ok(guarded.identification?.risk_notes?.includes("严禁"));
    assert.equal(appendRiskNotes(guarded.reply_markdown, guarded.identification?.risk_notes), guarded.reply_markdown);
    assert.equal(appendRiskNotes("正文\n\n已有提醒", "已有提醒\n\n新增提醒"), "正文\n\n已有提醒\n\n新增提醒");
  });
});
