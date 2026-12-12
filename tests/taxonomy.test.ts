import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaxonomyDetails, TaxonomyDisclosure } from "../components/TaxonomyDisclosure";
import { exportFieldGuideMarkdown } from "../lib/field-guide-db";
import { extractINaturalistTaxonomy } from "../lib/inaturalist";
import { safeParseIdentifyAnswer } from "../lib/safe-json";
import { IdentificationSchema, TAXONOMY_RANKS } from "../lib/schema";
import { formatTaxonomySummary, getTaxonomyDetailItems, getTaxonomySummaryItems } from "../lib/taxonomy";

const dog = {
  name: "Canis familiaris", rank: "species", preferred_common_name: "狗",
  ancestors: [
    { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
    { name: "Chordata", rank: "phylum", preferred_common_name: "脊索动物门" },
    { name: "Vertebrata", rank: "subphylum", preferred_common_name: "脊椎动物亚门" },
    { name: "Mammalia", rank: "class", preferred_common_name: "哺乳纲" },
    { name: "Theria", rank: "subclass", preferred_common_name: "兽亚纲" },
    { name: "Carnivora", rank: "order", preferred_common_name: "食肉目" },
    { name: "Canidae", rank: "family", preferred_common_name: "犬科" },
    { name: "Canis", rank: "genus", preferred_common_name: "犬属" },
  ],
};

describe("iNaturalist seven-level taxonomy", () => {
  it("preserves the returned hybrid, displays it explicitly, and retains it through response and saved JSON parsing", () => {
    const taxonomy = extractINaturalistTaxonomy({ name: "Lycoris × albiflora", rank: "hybrid", preferred_common_name: "乳白石蒜",
      ancestors: [{ name: "Plantae", rank: "kingdom", preferred_common_name: "植物界" },
        { name: "Amaryllidaceae", rank: "family", preferred_common_name: "石蒜科" },
        { name: "Lycoris", rank: "genus", preferred_common_name: "石蒜属" }],
    })!;
    assert.equal(taxonomy.hybrid, "乳白石蒜 (Lycoris × albiflora)");
    assert.equal(taxonomy.species, undefined, "a hybrid is not fabricated as an ordinary species");
    const rows = getTaxonomyDetailItems(taxonomy);
    assert.equal(rows.at(-1)?.label, "杂交种");
    assert.ok(!rows.some(row => row.rank === "species"));
    const html = renderToStaticMarkup(createElement(TaxonomyDetails, { taxonomy }));
    assert.ok(html.includes("杂交种</dt>"));
    assert.ok(html.includes("乳白石蒜 (Lycoris × albiflora)"));
    assert.ok(!html.includes(">种</dt>"));
    assert.ok(html.includes("w-10"), "the longer label has enough width to stay on one line");
    assert.equal(formatTaxonomySummary(taxonomy), "石蒜科 (Amaryllidaceae) / 石蒜属 (Lycoris)");
    const saved = IdentificationSchema.parse(JSON.parse(JSON.stringify({ category: "plant", common_name: "乳白石蒜", taxonomy })));
    assert.deepEqual(saved.taxonomy, taxonomy);
    const parsed = safeParseIdentifyAnswer(JSON.stringify({ status: "identified", reply_markdown: "杂交类群。",
      identification: { category: "plant", common_name: "乳白石蒜", confidence: 0.95, taxonomy } }));
    assert.equal(parsed.parsed.identification?.taxonomy.hybrid, taxonomy.hybrid);
    assert.equal(parsed.parsed.identification?.taxonomy.source, "model");
  });

  it("keeps a real species ancestor when a hybrid is also provided", () => {
    const rows = getTaxonomyDetailItems({ family: "测试科", genus: "测试属", species: "已返回的祖先种", hybrid: "已返回的杂交类群" });
    assert.deepEqual(rows.slice(-2).map(row => row.label), ["种", "杂交种"]);
  });

  it("extracts exact ranks and adds the current species without confusing intermediate ranks", () => {
    const taxonomy = extractINaturalistTaxonomy(dog)!;
    assert.equal(taxonomy.source, "inaturalist");
    assert.deepEqual(TAXONOMY_RANKS.map(rank => taxonomy[rank]), [
      "动物界 (Animalia)", "脊索动物门 (Chordata)", "哺乳纲 (Mammalia)", "食肉目 (Carnivora)",
      "犬科 (Canidae)", "犬属 (Canis)", "狗 (Canis familiaris)",
    ]);
    assert.ok(!JSON.stringify(taxonomy).includes("Vertebrata"));
  });

  it("uses the species ancestor when the current taxon is a subspecies", () => {
    const taxonomy = extractINaturalistTaxonomy({
      name: "Panthera tigris altaica", rank: "subspecies", preferred_common_name: "东北虎",
      ancestors: [
        { name: "Panthera", rank: "genus", preferred_common_name: "豹属" },
        { name: "Panthera tigris", rank: "species", preferred_common_name: "虎" },
      ],
    })!;
    assert.equal(taxonomy.species, "虎 (Panthera tigris)");
    assert.ok(!JSON.stringify(taxonomy).includes("altaica"));
  });

  it("does not invent missing lower or upper ranks for genus-level results", () => {
    const taxonomy = extractINaturalistTaxonomy({
      name: "Monstera", rank: "genus", preferred_common_name: "龜背竹屬",
      ancestors: [{ name: "Araceae", rank: "family", preferred_common_name: "天南星科" }],
    })!;
    assert.equal(taxonomy.genus, "龟背竹属 (Monstera)");
    assert.equal(taxonomy.family, "天南星科 (Araceae)");
    assert.equal(taxonomy.kingdom, undefined);
    assert.equal(taxonomy.species, undefined);
    assert.equal(extractINaturalistTaxonomy({ name: "Canis familiaris", rank: "species" }), undefined);
  });

  it("keeps the full source-backed taxonomy through response schema parsing", () => {
    const taxonomy = extractINaturalistTaxonomy(dog)!;
    const checked = IdentificationSchema.parse({ category: "animal", common_name: "法国斗牛犬", taxonomy });
    assert.deepEqual(checked.taxonomy, taxonomy);
  });

  it("parses model seven-rank taxonomy while cleaning placeholders and preserving gaps", () => {
    const parsed = safeParseIdentifyAnswer(JSON.stringify({
      status: "identified", reply_markdown: "测试。", identification: {
        category: "insect", common_name: "螳螂", confidence: 0.9,
        taxonomy: {
          kingdom: "动物界 (Animalia)",
          phylum: "未提供",
          class: "昆虫纲 (Insecta)",
          order: "",
          family: "螳螂科 (Mantidae)",
          genus: "未知属",
          species: "大刀螳 (Tenodera sinensis)",
          source: "inaturalist",
        },
      },
    }));
    const taxonomy = parsed.parsed.identification!.taxonomy;
    assert.equal(taxonomy.source, "model");
    assert.equal(taxonomy.kingdom, "动物界 (Animalia)");
    assert.equal(taxonomy.phylum, undefined);
    assert.equal(taxonomy.class, "昆虫纲 (Insecta)");
    assert.equal(taxonomy.order, undefined);
    assert.equal(taxonomy.family, "螳螂科 (Mantidae)");
    assert.equal(taxonomy.genus, "未知属");
    assert.equal(taxonomy.species, "大刀螳 (Tenodera sinensis)");
    assert.equal(formatTaxonomySummary(taxonomy), "昆虫纲 (Insecta) / 螳螂科 (Mantidae)");
  });
});

describe("taxonomy summary selection and disclosure UI", () => {
  it("removes category labels and separators while keeping the accessible disclosure button", () => {
    const html = renderToStaticMarkup(createElement(TaxonomyDisclosure, {
      taxonomy: extractINaturalistTaxonomy(dog)!, taxonId: 47144,
    }));
    assert.ok(!html.includes("ANIMAL"));
    assert.ok(!html.includes(">动物<"));
    assert.ok(!html.includes(">昆虫<"));
    assert.ok(!html.includes(">植物<"));
    assert.ok(!html.includes(">·<"));
    assert.ok(html.indexOf("展开完整分类") < html.indexOf("犬科 (Canidae) / 犬属 (Canis)"));
    assert.match(html, /aria-expanded="false"/);
    assert.ok(html.includes("犬科 (Canidae) / 犬属 (Canis)"));
    assert.ok(!html.includes("哺乳纲 (Mammalia)"));
    assert.ok(html.includes("科、属来源：iNaturalist"));
  });

  it("falls back to the lowest two available non-species ranks for iNaturalist lineages", () => {
    const orderLevel = extractINaturalistTaxonomy({
      name: "Mantodea", rank: "order", preferred_common_name: "螳螂目",
      ancestors: [
        { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
        { name: "Arthropoda", rank: "phylum", preferred_common_name: "节肢动物门" },
        { name: "Insecta", rank: "class", preferred_common_name: "昆虫纲" },
      ],
    })!;
    assert.equal(formatTaxonomySummary(orderLevel), "昆虫纲 (Insecta) / 螳螂目 (Mantodea)");
    const orderHtml = renderToStaticMarkup(createElement(TaxonomyDisclosure, {
      taxonomy: orderLevel, taxonId: 48112,
    }));
    assert.ok(orderHtml.includes("昆虫纲 (Insecta) / 螳螂目 (Mantodea)"));
    assert.ok(orderHtml.includes("纲、目来源：iNaturalist"));
    assert.ok(!orderHtml.includes("未提供"));

    const familyLevel = extractINaturalistTaxonomy({
      name: "Mantidae", rank: "family", preferred_common_name: "螳螂科",
      ancestors: [
        { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
        { name: "Insecta", rank: "class", preferred_common_name: "昆虫纲" },
        { name: "Mantodea", rank: "order", preferred_common_name: "螳螂目" },
      ],
    })!;
    assert.equal(formatTaxonomySummary(familyLevel), "螳螂目 (Mantodea) / 螳螂科 (Mantidae)");

    const classLevel = extractINaturalistTaxonomy({
      name: "Insecta", rank: "class", preferred_common_name: "昆虫纲",
      ancestors: [
        { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
        { name: "Arthropoda", rank: "phylum", preferred_common_name: "节肢动物门" },
      ],
    })!;
    assert.equal(formatTaxonomySummary(classLevel), "节肢动物门 (Arthropoda) / 昆虫纲 (Insecta)");

    const phylumLevel = extractINaturalistTaxonomy({
      name: "Arthropoda", rank: "phylum", preferred_common_name: "节肢动物门",
      ancestors: [
        { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
      ],
    })!;
    assert.equal(formatTaxonomySummary(phylumLevel), "动物界 (Animalia) / 节肢动物门 (Arthropoda)");
  });

  it("skips missing intermediate ranks and strictly excludes species for both iNaturalist and model outputs", () => {
    const inatMissingFamily = extractINaturalistTaxonomy({
      name: "Incertus", rank: "genus", preferred_common_name: "未定科属",
      ancestors: [
        { name: "Animalia", rank: "kingdom", preferred_common_name: "动物界" },
        { name: "Coleoptera", rank: "order", preferred_common_name: "鞘翅目" },
      ],
    })!;
    assert.equal(formatTaxonomySummary(inatMissingFamily), "鞘翅目 (Coleoptera) / 未定科属 (Incertus)");
    assert.deepEqual(
      getTaxonomySummaryItems(inatMissingFamily).map((item) => item.rank),
      ["order", "genus"],
    );

    const modelGappedWithSpecies = safeParseIdentifyAnswer(JSON.stringify({
      status: "identified", reply_markdown: "测试。", identification: {
        category: "plant", common_name: "测试植物", confidence: 0.9,
        taxonomy: {
          kingdom: "植物界 (Plantae)",
          phylum: "",
          class: "",
          order: "蔷薇目 (Rosales)",
          family: "未提供",
          genus: "",
          species: "月季 (Rosa chinensis)",
        },
      },
    })).parsed.identification!.taxonomy;
    assert.equal(formatTaxonomySummary(modelGappedWithSpecies), "植物界 (Plantae) / 蔷薇目 (Rosales)");
    assert.ok(!formatTaxonomySummary(modelGappedWithSpecies).includes("Rosa chinensis"));

    const headAndTailOnly = {
      kingdom: "动物界 (Animalia)",
      family: "未提供",
      genus: "豹属 (Panthera)",
      species: "虎 (Panthera tigris)",
      source: "model" as const,
    };
    assert.equal(formatTaxonomySummary(headAndTailOnly), "动物界 (Animalia) / 豹属 (Panthera)");

    const singleRankPlusSpecies = {
      kingdom: "植物界 (Plantae)",
      family: "未知科",
      genus: "未知属",
      species: "银杏 (Ginkgo biloba)",
      source: "model" as const,
    };
    assert.equal(formatTaxonomySummary(singleRankPlusSpecies), "植物界 (Plantae)");

    const speciesOnly = {
      family: "未提供",
      genus: "未提供",
      species: "银杏 (Ginkgo biloba)",
      source: "inaturalist" as const,
    };
    assert.equal(formatTaxonomySummary(speciesOnly), "未提供");
    const emptyHtml = renderToStaticMarkup(createElement(TaxonomyDisclosure, { taxonomy: speciesOnly }));
    assert.ok(emptyHtml.includes("未提供"));
    assert.ok(!emptyHtml.includes("银杏"));
    assert.ok(emptyHtml.includes("分类来源：iNaturalist"));
  });

  it("uses the new taxonomy summary rule in exported Markdown", () => {
    const md = exportFieldGuideMarkdown({
      id: "entry-1",
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      favorite: false,
      thumbnails: [],
      chatHistory: [],
      result: {
        status: "identified",
        reply_markdown: "螳螂简介",
        clarification_questions: [],
        pipeline_trace: [],
        identification: {
          category: "insect",
          common_name: "螳螂",
          scientific_name: "Mantis",
          taxonomy: {
            kingdom: "动物界 (Animalia)",
            phylum: "节肢动物门 (Arthropoda)",
            class: "昆虫纲 (Insecta)",
            order: "螳螂目 (Mantodea)",
            family: "未提供",
            genus: "未提供",
            source: "inaturalist",
          },
          confidence: 0.9,
          key_visual_features: [],
          habitat_and_care: "",
          verification: { source: "inaturalist", taxon_id: 48112 },
        },
      },
    });
    assert.ok(md.includes("- **分类学**：昆虫纲 (Insecta) / 螳螂目 (Mantodea)"));
    assert.ok(!md.includes("未提供 · 未提供"));
  });
});
