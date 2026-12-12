import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownView } from "../components/MarkdownView";

function render(content: string) {
  return renderToStaticMarkup(createElement(MarkdownView, { content }));
}

describe("Markdown numeric ranges", () => {
  it("keeps multiple numeric ranges literal instead of striking out the intervening text", () => {
    const content = "通常形态特征：体长100~130厘米，体重通常在30~55千克之间。";
    const html = render(content);
    assert.ok(html.includes(content));
    assert.ok(!html.includes("<del>"));
  });

  it("preserves intentional double-tilde deletion and single-tilde prose", () => {
    const html = render("~~旧描述~~ 新描述，约~100厘米~，范围100～130厘米。");
    assert.ok(html.includes("<del>旧描述</del>"));
    assert.ok(html.includes("约~100厘米~"));
    assert.ok(html.includes("100～130厘米"));
  });
});

describe("Markdown table rendering", () => {
  it("renders checkmarks in comparison table cells instead of LaTeX commands", () => {
    const html = render([
      "| 特征 | 波士顿梗 | 法国斗牛犬 |",
      "| --- | --- | --- |",
      String.raw`| 耳尖 | 较尖 \checkmark | 较圆 |`,
      String.raw`| 色调 | 经典的黑白燕尾服 \checkmark | 多色 |`,
      String.raw`| 褶皱 | 较少 $\checkmark$ | 较多且深 |`,
    ].join("\n"));
    assert.match(html, /<table\b/);
    assert.equal((html.match(/✓/g) ?? []).length, 3);
    assert.ok(!html.includes("checkmark"));
  });

  it("renders the flower comparison as a table with formatted cells", () => {
    const html = render([
      "**总结对比表：**", "",
      "| 特征 | 三色堇 (Pansy) | 紫罗兰 (Violet) |",
      "| :--- | :--- | :--- |",
      "| **花朵尺寸** | 较大，花瓣宽阔 | 较小，形态纤巧 |",
      "| **颜色分布** | 多色组合，有明显的面孔图案 | 多为纯色（深紫/蓝） |",
      "| **香味** | 基本无香 | 浓郁甜香 |",
      "| **主要属性** | 园艺改良种，观色为主 | 野生或半野生，观香为主 |",
    ].join("\n"));
    assert.equal((html.match(/<table\b/g) ?? []).length, 1);
    assert.equal((html.match(/<th\b/g) ?? []).length, 3);
    assert.equal((html.match(/<td\b/g) ?? []).length, 12);
    assert.match(html, /<thead\b/);
    assert.match(html, /<tbody\b/);
    assert.match(html, /<strong[^>]*>花朵尺寸<\/strong>/);
    assert.ok(html.includes("三色堇 (Pansy)"));
    assert.ok(!html.includes(":---"));
  });

  it("preserves column alignment, escaped pipes and inline code", () => {
    const html = render([
      "名称 | 说明 | 数量",
      ":--- | :---: | ---:",
      "*样本* | A\\|B 与 `code` | 3",
    ].join("\n"));
    assert.match(html, /<th[^>]*style="text-align:left"/);
    assert.match(html, /<th[^>]*style="text-align:center"/);
    assert.match(html, /<th[^>]*style="text-align:right"/);
    assert.ok(html.includes("A|B"));
    assert.match(html, /<code[^>]*>code<\/code>/);
    assert.match(html, /<em[^>]*>样本<\/em>/);
  });

  it("keeps paragraphs around a table in their own blocks", () => {
    const html = render("对比如下：\n\n| 名称 | 特点 |\n| --- | --- |\n| A | 大 |\n\n观察时请注意花瓣。");
    assert.match(html, /<p[^>]*>对比如下：<\/p>/);
    assert.match(html, /<table\b/);
    assert.match(html, /<p[^>]*>观察时请注意花瓣。<\/p>/);
  });

  it("does not turn ordinary pipes or fenced examples into tables", () => {
    const html = render("A | B 是两个选项。\n\n```markdown\n| A | B |\n| --- | --- |\n```");
    assert.ok(!html.includes("<table"));
    assert.match(html, /<pre\b/);
    assert.ok(html.includes("| --- | --- |"));
  });

  it("retains headings, nested lists, quotes, links and LaTeX cleanup", () => {
    const html = render([
      "### 辨识依据", "",
      "- **颜色**", "  - *紫色*", "",
      "> 保持距离。", "",
      "[参考资料](https://example.com/species)", "",
      String.raw`置信度 $\text{99\%}$，价格 $10 到 $20。`,
    ].join("\n"));
    assert.match(html, /<h3\b/);
    assert.equal((html.match(/<ul\b/g) ?? []).length, 2);
    assert.match(html, /<blockquote\b/);
    assert.match(html, /href="https:\/\/example.com\/species"/);
    assert.ok(html.includes("99%"));
    assert.ok(html.includes("$10 到 $20"));
  });

  it("does not render raw HTML or executable link URLs from model output", () => {
    const html = render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[点击](javascript:alert%281%29)');
    assert.ok(!html.includes("<script"));
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("onerror"));
    assert.ok(!html.includes("javascript:"));
  });
});
