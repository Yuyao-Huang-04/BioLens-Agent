import { json, root } from "./config";
import {
  assertSafeImageRelPath,
  loadEvalImageSync,
  reportImageHref,
  type EvalImageInfo,
} from "./images";
import type { Rows } from "./analytics";
import type { Sample, Trial } from "./schema";

function esc(s: unknown) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveDisplayImage(
  name: string,
  recorded: Map<string, EvalImageInfo>,
): { href: string; label: string; info?: EvalImageInfo } {
  const safeName = assertSafeImageRelPath(name);
  const fromTrial = recorded.get(safeName);
  if (fromTrial) {
    return {
      href: reportImageHref(fromTrial.effectivePath),
      label: fromTrial.preprocessed
        ? `${safeName} (评估副本 · orig:${fromTrial.originalHash.slice(0, 8)} / eval:${fromTrial.effectiveHash.slice(0, 8)})`
        : `${safeName} (orig:${fromTrial.originalHash.slice(0, 8)})`,
      info: fromTrial,
    };
  }
  try {
    const { info } = loadEvalImageSync(safeName);
    return {
      href: reportImageHref(info.effectivePath),
      label: info.preprocessed
        ? `${safeName} (评估副本 · orig:${info.originalHash.slice(0, 8)} / eval:${info.effectiveHash.slice(0, 8)})`
        : `${safeName} (orig:${info.originalHash.slice(0, 8)})`,
      info,
    };
  } catch {
    return {
      href: reportImageHref(`${root}/images/${safeName}`),
      label: safeName,
    };
  }
}

export function explorer(dir: string, rows: Rows) {
  return [...new Set(rows.map((r) => r.id))]
    .map((id) => {
      const matches = rows.filter((r) => r.id === id);
      const data = matches.map((r) => json(dir + "/" + r.trace) as { sample: Sample; trial: Trial });
      const c = data[0].sample;
      const recordedImages = new Map<string, EvalImageInfo>();
      for (const entry of data) {
        for (const img of entry.trial.images ?? []) {
          if (!recordedImages.has(img.name)) recordedImages.set(img.name, img);
        }
      }
      const questions = c.steps
        .map(
          (s) =>
            "<p>" +
            esc(s.question) +
            "</p>" +
            s.images
              .map((n) => {
                const img = resolveDisplayImage(n, recordedImages);
                return (
                  '<figure style="display:inline-block;margin:4px 8px 4px 0"><img loading="lazy" width="180" alt="' +
                  esc(img.label) +
                  '" title="' +
                  esc(img.label) +
                  '" src="' +
                  esc(img.href) +
                  '"><figcaption><small>' +
                  esc(img.label) +
                  "</small></figcaption></figure>"
                );
              })
              .join(""),
        )
        .join("");
      return (
        "<details><summary>" +
        esc(id) +
        " · " +
        esc(c.suite) +
        "</summary>" +
        questions +
        "<p>参考 " +
        esc([...c.expected.names, ...c.expected.facts].join(" / ")) +
        '</p><div class="grid">' +
        matches
          .map((r, i) => {
            const turns = data[i].trial.turns
              .map(
                (t, n) =>
                  "<h4>第 " +
                  (n + 1) +
                  " 轮</h4>" +
                  t.drafts
                    .filter((d) => d.withheld)
                    .map(
                      (d) =>
                        "<details><summary>被拦截的草稿 · " +
                        esc(d.missing.join(", ")) +
                        "</summary><pre>" +
                        esc(d.text) +
                        "</pre></details>",
                    )
                    .join("") +
                  "<pre>" +
                  esc(t.output?.reply_markdown ?? t.error) +
                  "</pre>" +
                  "<details><summary>执行过程</summary>" +
                  t.spans
                    .map(
                      (s) =>
                        "<p>" +
                        esc(s.name) +
                        " · " +
                        esc(s.status) +
                        " · " +
                        s.duration_ms +
                        " ms</p>",
                    )
                    .join("") +
                  "</details>",
              )
              .join("");
            return (
              "<section><b>" +
              esc(r.variant) +
              " #" +
              r.repeat +
              " " +
              esc(r.prediction) +
              '</b> <a href="' +
              esc(r.trace) +
              '">Trace</a>' +
              turns +
              "<p>" +
              esc(r.review?.reason) +
              "</p><pre>" +
              esc(
                JSON.stringify(
                  {
                    scores: r.scores,
                    metrics: r.metrics,
                    modelUsage: r.modelUsage,
                    flags: r.critical,
                    errors: r.errors,
                    claims: r.review?.claims,
                  },
                  null,
                  2,
                ),
              ) +
              "</pre></section>"
            );
          })
          .join("") +
        "</div></details>"
      );
    })
    .join("");
}
