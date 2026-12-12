import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeGeographyTags, selectGeographyTag, geographyLabel } from "../lib/geography-tags";
import { normalizeAnimalTags, animalBodyMarkdown, animalTagsToMarkdown } from "../lib/animal-tags";
import { normalizePlantProfile, plantProfileToMarkdown } from "../lib/plant-profile";
import { IdentificationSchema, AgentIdentifyResponseSchema, type GeographyTags } from "../lib/schema";
import { safeParseIdentifyAnswer, enforceSafetyAndConfidenceRules } from "../lib/safe-json";

const state = (origin = true, distribution = true): GeographyTags => ({
  origin: { valuable: origin, value: "示例原生区域" }, distribution: { valuable: distribution, value: "示例分布区域" },
});
const extras = [{ label: "独特外观", value: "形态事实" }, { label: "生态特点", value: "生态事实" },
  { label: "辨识特点", value: "辨识事实" }, { label: "文化象征", value: "文化事实" }];

describe("origin or distribution tag selection", () => {
  it("selects the valuable candidate, neither when both lack value, or either random branch when both matter", () => {
    assert.equal(selectGeographyTag(state(true, false)).selected, "原产地");
    assert.equal(selectGeographyTag(state(false, true)).selected, "分布");
    assert.equal(selectGeographyTag(state(false, false)).selected, undefined);
    assert.equal(selectGeographyTag(state(), () => 0).selected, "原产地");
    const chosen = selectGeographyTag(state(), () => 0.99);
    assert.equal(chosen.selected, "分布");
    assert.equal(selectGeographyTag(chosen, () => { throw new Error("must not redraw"); }), chosen);
  });
  it("does not display missing facts or trust a model-authored preselection", () => {
    const normalized = normalizeGeographyTags({ ...state(true, false), selected: "分布" });
    assert.equal(normalized.selected, "原产地");
    assert.equal(normalizeGeographyTags({ origin: { valuable: true, value: "待核实" }, distribution: { valuable: true, value: "" } }).selected, undefined);
  });
  for (const category of ["plant", "animal"] as const) {
    it(`${category} still fills four honest tags when geography and all other facts are missing`, () => {
      const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "资料不足。", identification: { category, confidence: 0.9 } }));
      const result = enforceSafetyAndConfidenceRules(parsed.parsed);
      const id = result.identification!;
      const tags = category === "plant" ? id.plant_profile!.tags : id.animal_tags!;
      assert.equal(tags.length, 4);
      assert.ok(!tags.some((tag) => geographyLabel(tag.label)));
    });
    it(`${category} keeps four tags and only the chosen geography fact across repeated normalization and saving`, () => {
      for (const [origin, distribution] of [[true, true], [true, false], [false, true], [false, false]]) {
        const geography = selectGeographyTag(state(origin, distribution), () => 0.99);
        const id = IdentificationSchema.parse({ category, confidence: 0.95, geography_tags: geography,
          taxonomy: { family: "示例科", genus: "示例属" }, key_visual_features: ["形态细节"] });
        const rawTags = [{ label: "原产地", value: "不要借用模型标签中的旧内容" }, { label: "分布范围", value: "不要重复分布" }, ...extras];
        const tags = category === "plant" ? normalizePlantProfile({ tags: rawTags }, id).tags : normalizeAnimalTags(rawTags, id);
        assert.equal(tags.length, 4);
        assert.equal(tags.filter((tag) => geographyLabel(tag.label)).length, geography.selected ? 1 : 0);
        const expected = geography.selected ? { label: geography.selected, value: geography.selected === "原产地" ? geography.origin.value : geography.distribution.value } : undefined;
        assert.deepEqual(tags.find((tag) => geographyLabel(tag.label)), expected);
        if (category === "plant") id.plant_profile = normalizePlantProfile({ tags }, id);
        else id.animal_tags = tags;
        const saved = IdentificationSchema.parse(JSON.parse(JSON.stringify(id)));
        const reloaded = category === "plant" ? normalizePlantProfile(saved.plant_profile, saved).tags : normalizeAnimalTags(saved.animal_tags, saved);
        assert.deepEqual(reloaded, tags);
        if (category === "animal") {
          const markdown = animalTagsToMarkdown("正文", tags);
          assert.equal(animalBodyMarkdown(markdown), "正文");
          assert.equal(animalTagsToMarkdown(markdown, tags), markdown);
        } else assert.ok(!plantProfileToMarkdown(saved.plant_profile!).includes("不要重复分布"));
      }
    });
    it(`${category} parses value judgments and keeps one saved choice through the identify flow`, () => {
      const raw = { category, confidence: 0.95, geography_tags: state(), animal_tags: extras, plant_profile: { tags: extras } };
      const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "介绍", identification: raw }));
      const guarded = enforceSafetyAndConfidenceRules(parsed.parsed);
      const saved = AgentIdentifyResponseSchema.parse(JSON.parse(JSON.stringify({ ...guarded, pipeline_trace: [] })));
      const selected = saved.identification!.geography_tags!.selected;
      assert.ok(selected === "原产地" || selected === "分布");
      const again = enforceSafetyAndConfidenceRules(saved);
      assert.equal(again.identification!.geography_tags!.selected, selected);
      assert.equal(again.reply_markdown, saved.reply_markdown);
    });
  }
});
