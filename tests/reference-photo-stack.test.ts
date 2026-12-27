import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReferencePhotoStack, resolveUserPreviewUrls } from "../components/ReferencePhotoStack";
import type { ReferenceImage } from "../lib/schema";

describe("reference photo stack", () => {
  it("opens comparison through a single stack button with the primary photo first", () => {
    const images: ReferenceImage[] = [
      { url: "https://example.com/wiki.jpg", title: "Species", source: "wikipedia" },
      { url: "https://example.com/commons1.jpg", title: "Leaf", source: "wikimedia_commons" },
      { url: "https://example.com/commons2.jpg", title: "Flower", source: "wikimedia_commons" },
    ];
    const html = renderToStaticMarkup(createElement(ReferencePhotoStack, {
      images,
      speciesName: "龟背竹",
      userPreviewUrls: ["data:image/jpeg;base64,AAA", "data:image/jpeg;base64,BBB"],
    }));
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
    assert.match(html, /打开龟背竹实拍与参考图对比/);
    assert.equal((html.match(/<img\b/g) ?? []).length, 3);
    assert.ok(html.indexOf("wiki.jpg") < html.indexOf("commons1.jpg"));
    assert.match(html, /data-count="3"/);
    assert.ok(!html.includes('role="dialog"'));
  });

  it("resolves up to 3 user specimen preview URLs with single-url fallback", () => {
    assert.deepEqual(
      resolveUserPreviewUrls(["  ", "data:image/jpeg;base64,1", "data:image/jpeg;base64,2", "data:image/jpeg;base64,3", "data:image/jpeg;base64,4"]),
      ["data:image/jpeg;base64,1", "data:image/jpeg;base64,2", "data:image/jpeg;base64,3"],
    );
    assert.deepEqual(
      resolveUserPreviewUrls([], "data:image/jpeg;base64,only"),
      ["data:image/jpeg;base64,only"],
    );
    assert.deepEqual(resolveUserPreviewUrls(undefined, undefined), []);
  });

  it("renders no empty or fabricated photo cards", () => {
    const html = renderToStaticMarkup(createElement(ReferencePhotoStack, { images: [], speciesName: "未知" }));
    assert.match(html, /暂无合适参考图/);
    assert.ok(!html.includes("<img") && !html.includes("<button"));
  });

  it("uses the stored preview as the cover even when the remote host is offline", () => {
    const html = renderToStaticMarkup(createElement(ReferencePhotoStack, { speciesName: "龟背竹",
      images: [{ url: "https://example.com/remote.jpg", title: "Leaf", source: "wikimedia_commons",
        preview_data_url: "data:image/webp;base64,AAAA" }] }));
    assert.match(html, /src="data:image\/webp;base64,AAAA"/);
    assert.doesNotMatch(html, /remote.jpg/);
  });

  it("distinguishes retrieval failure from a lack of verified matches", () => {
    for (const issue of ["search_failed", "no_match"] as const) {
      const html = renderToStaticMarkup(createElement(ReferencePhotoStack, { images: [], speciesName: "龟背竹",
        scientificName: "Monstera deliciosa", issue }));
      assert.match(html, issue === "search_failed" ? /图库检索失败/ : /暂无匹配照片/);
      assert.match(html, /search=Monstera%20deliciosa/);
      assert.doesNotMatch(html, /<img/);
    }
  });
});
