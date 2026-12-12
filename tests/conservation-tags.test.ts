import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdentifyResultView } from "../components/IdentifyResultView";
import { IUCN_CHINESE_LEVELS, selectConservationTag } from "../lib/conservation-tags";
import { normalizePlantProfile, plantProfileToMarkdown } from "../lib/plant-profile";
import { IdentificationSchema, PlantConservationSchema, PlantProfileSchema, type PlantConservation } from "../lib/schema";

const base = { scientific_name: "Example species", checked_at: "2026-12-03T00:00:00Z" };
const protection: NonNullable<PlantConservation["protection"]> = {
  level: "国家一级", source_url: "https://www.plantplus.cn/bhzw/info/157", source_title: "国家重点保护野生植物名录",
};
const iucn: NonNullable<PlantConservation["iucn"]> = {
  category: "EN", level: "濒危", source_url: "https://www.iucnredlist.org/species/1/2", source_title: "国际自然保护联盟全球评估",
};

describe("verified conservation tag selection", () => {
  it("emits neither tag on no match without sampling", () => {
    assert.equal(selectConservationTag(base, () => { throw new Error("No random draw needed"); }).selected_tag, undefined);
  });
  it("always displays a national protection match", () => {
    for (const level of ["国家一级", "国家二级"] as const) {
      assert.deepEqual(selectConservationTag({ ...base, protection: { ...protection, level } }).selected_tag, { label: "保护级别", value: level });
    }
  });
  it("does not accept provincial-only protection after the scope change", () => {
    assert.equal(PlantConservationSchema.safeParse({ ...base, protection: { ...protection, level: "地方重点" } }).success, false);
  });
  it("always displays the requested Chinese IUCN levels without letter codes", () => {
    for (const [category, level] of Object.entries(IUCN_CHINESE_LEVELS)) {
      const assessment = PlantConservationSchema.parse({ ...base, iucn: { ...iucn, category, level } });
      assert.deepEqual(selectConservationTag(assessment).selected_tag, { label: "濒危等级", value: level });
    }
  });
  it("excludes unrequested LC, DD and NE categories from the hit schema", () => {
    for (const category of ["LC", "DD", "NE"]) assert.equal(PlantConservationSchema.safeParse({ ...base, iucn: { ...iucn, category } }).success, false);
  });
  it("randomly selects exactly one of two hits and preserves both source records", () => {
    const both = { ...base, protection, iucn };
    const first = selectConservationTag(both, () => 0.1);
    const second = selectConservationTag(both, () => 0.9);
    assert.deepEqual(first.selected_tag, { label: "保护级别", value: "国家一级" });
    assert.deepEqual(second.selected_tag, { label: "濒危等级", value: "濒危" });
    assert.deepEqual(second.protection, protection);
    assert.deepEqual(first.iucn, iucn);
    assert.equal(selectConservationTag(first, () => { throw new Error("Must not resample"); }), first);
  });
  it("keeps the selected hit in the four tags even if all other slots were occupied", () => {
    const id = IdentificationSchema.parse({ category: "plant", verification: {
      source: "unverified", plant_conservation: selectConservationTag({ ...base, protection, iucn }, () => 0.9),
    } });
    const profile = normalizePlantProfile({ fragrance_featured: true, tags: [
      { label: "香气浓度", value: "浓郁" }, { label: "花期", value: "春季" },
      { label: "原产地", value: "待核实" }, { label: "花语", value: "幸福" },
      { label: "保护级别", value: "国家二级" },
    ] }, id);
    assert.equal(profile.tags.length, 4);
    assert.deepEqual(profile.tags.map((tag) => tag.label), ["濒危等级", "香气浓度", "花期", "原产地"]);
    assert.ok(PlantProfileSchema.safeParse(profile).success);
    assert.ok(plantProfileToMarkdown(profile).includes("濒危等级：濒危"));
    assert.ok(!plantProfileToMarkdown(profile).includes("国家二级"));
  });
  it("discards unsourced model protection labels and does not treat them as database hits", () => {
    const profile = normalizePlantProfile({ tags: [{ label: "保护级别", value: "国家一级" }, { label: "濒危等级", value: "极危" }] }, IdentificationSchema.parse({ category: "plant" }));
    assert.equal(profile.tags.length, 4);
    assert.ok(!profile.tags.some((tag) => /保护|濒危/.test(tag.label)));
  });
  it("shows the selected Chinese tag without source links or the old IUCN badge", () => {
    const assessment = selectConservationTag({ ...base, protection, iucn }, () => 0);
    const id = IdentificationSchema.parse({ category: "plant", confidence: 0.95, verification: {
      source: "unverified", conservation_status: "EN 濒危 (IUCN)", plant_conservation: assessment,
    } });
    id.plant_profile = normalizePlantProfile(undefined, id);
    const html = renderToStaticMarkup(createElement(IdentifyResultView, {
      result: { status: "identified", reply_markdown: plantProfileToMarkdown(id.plant_profile), clarification_questions: [], pipeline_trace: [], identification: id },
      isIdentifying: false, errorMessage: null, isSaved: false, hideReasoningTab: true,
      onSaveToGuide() {}, onExportMarkdown() {}, onStartFollowupCapture() {}, onRetryIdentify() {},
    }));
    assert.match(html, /保护级别：/);
    assert.match(html, /国家一级/);
    assert.ok(!html.includes("国家保护名录依据"));
    assert.ok(!html.includes(protection.source_url));
    assert.ok(!html.includes("EN 濒危 (IUCN)"));
    assert.ok(!html.includes("全球濒危评估依据"));
  });
});
