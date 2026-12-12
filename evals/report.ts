import { aggregate, type compare } from "./analytics";
import type { Result } from "./schema";

function esc(s: unknown) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
const pct = (v?: number) => (v === undefined ? "—" : (v * 100).toFixed(1) + "%");
const table = (head: string, rows: string[]) =>
  `<div class="scroll"><table><thead><tr>${head
    .split("|")
    .map((h) => "<th>" + h + "</th>")
    .join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
const tr = (...cells: unknown[]) => "<tr>" + cells.map((v) => "<td>" + esc(v) + "</td>").join("") + "</tr>";
const suiteLabels: Record<string, string> = {
  identification: "常规辨识",
  challenge: "易混候选",
  faults: "故障与回归",
  nonorganism: "非生物状态",
  risk: "真菌风险",
  chat: "上下文追问",
  clarification: "低置信度",
};
function comparison(label: string, c: ReturnType<typeof compare>) {
  return `<h3>${esc(label)} · ${c.pairs} 对</h3><p>改善 ${esc(c.fixed.join("、") || "无")}　退步 ${esc(c.regressions.join("、") || "无")}</p>
  <p>${esc(c.warnings.join(" · "))}</p>${table(
    "指标|独立任务|配对均值差|95% 区间",
    Object.entries(c.changes).map(([k, s]) => tr(k, s.n, s.delta, s.ci95?.join(" ~ ") ?? "—")),
  )}`;
}

export function report(title: string, rows: Result[], external?: ReturnType<typeof compare>) {
  const { groups, paired } = aggregate(rows);
  const first = rows[0];
  const offline = first.mode === "offline";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BioLens · ${esc(title)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f5f0;color:#17372e;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:1180px;margin:auto;padding:36px 4%}header{padding:30px;background:#113f36;color:white;border-radius:18px}
header small{letter-spacing:3px;color:#c5e8b7;font-weight:700}h1{margin:8px 0;font-size:clamp(25px,4vw,39px)}
header p{color:#d0e6dd;max-width:780px;margin-bottom:0}section{margin:30px 0}h2{font-size:21px;margin-bottom:10px}
.scroll{overflow:auto;border:1px solid #dde4da;border-radius:13px;background:white}table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
th,td{padding:11px 15px;white-space:nowrap;border-bottom:1px solid #e9eee9}th{background:#e6eee6;font-size:13px;color:#486054}
a{color:#116854}input,select{font:inherit;padding:7px;border:1px solid #b4c6bd;border-radius:7px;margin:0 5px 12px 0}
details{background:#fff;padding:10px 15px;border:1px solid #dde4da;border-radius:10px;margin:8px 0}summary{cursor:pointer}summary b{margin-right:10px}
pre{white-space:pre-wrap;word-break:break-word;background:#f7faf7;padding:12px;font:14px/1.8 system-ui}.bad{color:#a33720}.ok{color:#197447}
.bar{background:#e0ecdf;height:6px;border-radius:4px;margin:9px 0 14px;overflow:hidden}.bar i{display:block;height:100%;background:#478562}
small{overflow-wrap:anywhere}p{overflow-wrap:anywhere}
</style><main>
<header><small>BIOLENS　 /　 EVALUATION　 ·　 ${first.mode.toUpperCase()}</small>
<h1>${external ? "版本对比" : "智能体评估报告"}</h1><small>${esc(title)}</small>
<p>${
    offline
      ? "模型与网络响应均由脚本模拟。通过率反映运行时行为，不能用于推断真实识别准确率、速度或费用。"
      : first.mode === "hybrid"
        ? "真实模型与固定查询数据。照片标签取自社区观察记录，所有结论均待复核。"
        : "真实模型与真实工具。外部服务可能发生变化，请结合原始记录复核。"
  }</p></header>
<section><h2>实验概览</h2>${table(
    "组别|通过 / 总数|通过率|结果合格率|严重失败|修复触发|证据成功率|物种吻合率|延迟 P95|平均 Token",
    Object.entries(groups).map(([v, g]) =>
      tr(
        v,
        g.passed + " / " + g.n,
        pct(g.passed / g.n),
        pct(g.stats.outcomePass?.mean),
        g.critical.length,
        pct(g.stats.repaired?.mean),
        pct(g.stats.evidenceCoverage?.mean),
        pct(g.stats.speciesCorrect?.mean),
        g.stats.latencyMs.p95 + " ms",
        g.stats.tokens?.mean ?? "—",
      ),
    ),
  )}
<p>通过率检查全部规则，包括必需工具。结果合格率只检查输出、召回、安全和证据冲突。证据成功率按任务平均，未命中或服务异常仍计入尝试次数。缺少观测的数据用 — 表示。</p></section>
${Object.entries(groups)
  .map(
    ([v, g]) => `<section><h2>${esc(v)} 组 · 任务分布</h2>
<div class="bar"><i style="width:${pct(g.passed / g.n)}"></i></div>
${table(
  "任务类型|通过|失败|通过率|延迟 P50|延迟 P95",
  Object.entries(g.suites).map(([k, s]) =>
    tr(
      suiteLabels[k] ?? k,
      s.passed,
      s.failed,
      pct(s.passed / s.n),
      s.stats.latencyMs.p50 + " ms",
      s.stats.latencyMs.p95 + " ms",
    ),
  ),
)}
<details><summary>全部指标及有效样本数</summary>${table(
      "指标|有效次数|均值|P50|P95",
      Object.entries(g.stats).map(([k, s]) => tr(k, s.n, s.mean, s.p50, s.p95)),
    )}</details></section>`,
  )
  .join("")}
${
  external
    ? comparison("目标版本 − 基准版本", external)
    : Object.entries(paired)
        .map(
          ([v, c]) =>
            "<details><summary>配对比较 " +
            esc(v) +
            "</summary>" +
            comparison(v + " − " + first.variant, c) +
            "</details>",
        )
        .join("")
}
<section><h2>逐例复核</h2><input id="q" placeholder="查找样本、分组或失败原因"><select id="filter"><option value="">全部任务</option><option value="fail">仅失败</option><option value="repair">仅触发补证</option></select>
${rows
  .map(
    (r) => `<details class="case" data-kind="${r.pass ? "pass" : "fail"} ${r.metrics.repaired ? "repair" : ""}">
<summary><b class="${r.pass ? "ok" : "bad"}">${r.pass ? "通过" : "失败"}</b> ${esc(r.variant + " · " + r.id + " #" + r.repeat + "　" + (suiteLabels[r.suite] ?? r.suite) + "　" + r.failures.join(", "))}</summary>
<a href="${esc(r.trace)}">查看执行轨迹与修复快照</a>　${r.metrics.latencyMs} ms　模型请求 ${r.metrics.modelCalls} 次　工具执行 ${r.metrics.toolCalls} 次
${r.image && /^[a-f0-9]{16}\.jpg$/.test(r.image) ? '<p><img loading="lazy" alt="评估照片" style="max-width:100%;max-height:240px;border-radius:8px" src="../../evals/fixtures/images/' + esc(r.image) + '"></p>' : ""}
<p>预期　${esc(r.target ?? "—")}　　输出　${esc(r.actual ?? "—")}</p>
<pre>${esc(r.answer || r.error)}</pre></details>`,
  )
  .join("")}</section>
<script>const q=document.querySelector('#q'),f=document.querySelector('#filter');function showCases(){document.querySelectorAll('.case').forEach(el=>{el.hidden=!el.dataset.kind.includes(f.value)||!el.textContent.toLowerCase().includes(q.value.toLowerCase())})}q.oninput=f.onchange=showCases</script></main></html>`;
}
