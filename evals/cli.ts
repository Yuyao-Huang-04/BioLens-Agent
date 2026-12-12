import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolveModelSpec, isAllowedModelId } from "../lib/model-spec";
import { dataset, hash, withRegressions } from "./dataset";
import { Mode, Variant, Label, configuration, type Result } from "./schema";
import { executeTrial } from "./runner";
import { waitForSlot } from "./transport";
import { grade } from "./grade";
import { aggregate, compare } from "./analytics";
import { review, reviewTemplate } from "./review";
import { report } from "./report";
import { z } from "zod";

const str = { type: "string" } as const;
const {
  values: o,
  positionals: [command],
} = parseArgs({
  allowPositionals: true,
  options: {
    mode: str,
    interval: str,
    variants: str,
    model: str,
    repeat: str,
    limit: str,
    suite: str,
    split: str,
    id: str,
    name: str,
    base: str,
    target: str,
    group: str,
    run: str,
    judge: str,
    strict: { type: "boolean" },
    network: { type: "boolean" },
  },
});
const root = "eval-results";
const pathFor = (name?: string) => root + "/" + Label.parse(name);
const save = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
function previous(name?: string) {
  const dir = pathFor(name);
  if (!existsSync(dir + "/metrics.json")) throw Error("评估未完成或目录不存在 " + dir);
  const config = JSON.parse(readFileSync(dir + "/config.json", "utf8"));
  const rows: Result[] = readFileSync(dir + "/results.jsonl", "utf8")
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  for (const r of rows) {
    Label.parse(r.id);
    Variant.parse(r.variant);
    Mode.parse(r.mode);
    if (!/^traces\/[\w-]+\.json$/.test(r.trace)) throw Error("无效轨迹路径");
  }
  return { dir, config, rows };
}
const list = (s?: string) => s?.split(",").map((v) => Label.parse(v));
function network() {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  if (!process.env.GEMINI_API_KEY?.trim()) throw Error("真实模型需在 .env.local 或环境变量设置 GEMINI_API_KEY");
}
function fingerprint(roots: string[]) {
  const files = roots.flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((s) => /\.(ts|md|json)$/.test(s))
      .sort()
      .map((s) => root + "/" + s),
  );
  return hash(JSON.stringify(files.map((f) => [f, hash(readFileSync(f))])));
}
function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}
async function main() {
  const name = Label.parse(
    o.name ?? new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + randomUUID().slice(0, 8),
  );
  const dir = pathFor(name);
  if (command === "review") {
    if (o.judge) {
      network();
      if (!isAllowedModelId(o.judge)) throw Error("评审模型不在可用列表");
    }
    const run = previous(o.run);
    await review(run.dir, run.rows, o.judge);
    return;
  }
  if (command === "compare") {
    const a = previous(o.base),
      b = previous(o.target);
    const filter = (rows: Result[]) => rows.filter((r) => (o.group ? r.variant === o.group : true));
    const target = filter(b.rows);
    const cmp = compare(filter(a.rows), target);
    if (
      a.config.model.id !== b.config.model.id ||
      a.config.model.thinkingLevel !== b.config.model.thinkingLevel
    )
      cmp.warnings.push("模型配置不同");
    mkdirSync(dir);
    save(dir + "/comparison.json", { baseRun: o.base, targetRun: o.target, ...cmp });
    writeFileSync(
      dir + "/report.html",
      report(
        o.target + " vs " + o.base,
        target.map((r) => ({ ...r, trace: "../" + o.target + "/" + r.trace })),
        cmp,
      ),
    );
    console.log(dir + "/report.html", cmp.pairs, "对，退步", cmp.regressions, "改善", cmp.fixed, cmp.warnings);
    if (o.strict && (cmp.regressions.length || cmp.target.critical.length || cmp.warnings.length))
      process.exitCode = 1;
    return;
  }
  const source = command === "failures" ? previous(o.run) : null;
  if (o.mode && command !== "ablation") throw Error("--mode 仅供消融实验使用");
  const mode = Mode.parse(o.mode ?? source?.config.mode ?? (command === "ablation" ? "offline" : command));
  if (source && mode !== source.config.mode) throw Error("失败重跑必须与原运行模式一致");
  if (mode !== "offline") {
    if (command !== "hybrid" && command !== "live" && !o.network) throw Error("间接开启真实模型需要 --network");
    network();
    process.env.BIOLENS_EVAL_INTERVAL_MS = String(z.coerce.number().int().min(0).max(120000).parse(o.interval ?? 0));
  }
  const model = resolveModelSpec(o.model ?? source?.config.model.id, {
    thinkingLevel: source?.config.model.thinkingLevel,
  });
  if (!isAllowedModelId(model.id)) throw Error("模型不在可选列表");
  const variants = [
    ...new Set(
      (list(o.variants) ?? (command === "ablation" ? ["A", "B", "C", "D", "E", "F"] : ["F"])).map((v) =>
        Variant.parse(v),
      ),
    ),
  ];
  const repeat = z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .parse(o.repeat ?? 1);
  const limit = z.coerce
    .number()
    .int()
    .positive()
    .parse(o.limit ?? 100000);
  const ids = list(o.id),
    suites = list(o.suite);
  const cases = withRegressions(dataset())
    .filter(
      (c) =>
        (!ids || ids.includes(c.id)) &&
        (!suites || suites.includes(c.suite)) &&
        (!o.split || o.split === c.split) &&
        (mode === "offline" || !c.offlineOnly),
    )
    .slice(0, limit);
  if (!cases.length || ids?.some((id) => !cases.some((c) => c.id === id)))
    throw Error("没有匹配任务，故障脚本仅用于 offline");
  const jobs = source
    ? source.rows.flatMap((r) => {
        const c = cases.find((c) => c.id === r.id);
        return r.pass || !c || (o.group && o.group !== r.variant)
          ? []
          : [{ c, variant: r.variant, repeat: r.repeat }];
      })
    : cases.flatMap((c) =>
        Array.from({ length: repeat }, (_, i) =>
          variants.map((variant) => ({ c, variant, repeat: i + 1 })),
        ).flat(),
      );
  if (!jobs.length) {
    console.log("没有需要重跑的失败任务。");
    return;
  }
  mkdirSync(root, { recursive: true });
  mkdirSync(dir);
  mkdirSync(dir + "/traces");
  const config = {
    schema: "biolens.eval.v1",
    name,
    mode,
    intervalMs: Number(process.env.BIOLENS_EVAL_INTERVAL_MS ?? 0),
    created: new Date().toISOString(),
    model,
    git: gitHead(),
    appHash: fingerprint(["lib", "app/api"]),
    skillHash: fingerprint(["skills"]),
    evalHash: fingerprint(["evals"]),
    source: o.run,
    jobs: jobs.map(({ c, ...rest }) => ({ id: c.id, ...rest })),
  };
  save(dir + "/config.json", config);
  const rows: Result[] = [];
  const candidates = new Map<string, unknown>();
  console.log(name, mode, model.id, jobs.length, "次任务");
  for (const job of jobs) {
    const { c, variant, repeat } = job;
    if (mode !== "offline") await waitForSlot();
    const trial = await executeTrial(c, mode, variant, model.id);
    const result = grade(c, trial, mode, variant);
    const trace = "traces/" + c.id + "-" + variant + "-" + repeat + ".json";
    const row: Result = {
      ...result,
      hash: hash(JSON.stringify(c)),
      id: c.id,
      image: c.image,
      target: c.expected.names?.join(" / ") ?? c.expected.status,
      actual:
        trial.output && "status" in trial.output
          ? trial.output.identification?.scientific_name || trial.output.status
          : (trial.error ?? "chat"),
      suite: c.suite,
      split: c.split,
      mode,
      variant,
      repeat,
      trace,
    };
    save(dir + "/" + trace, {
      schema: config.schema,
      input: c,
      variant,
      policy: configuration(variant),
      repeat,
      ...trial,
    });
    appendFileSync(dir + "/results.jsonl", JSON.stringify(row) + "\n");
    if (!row.pass) {
      if (c.split === "development")
        candidates.set(c.id, { ...c, id: "recheck-" + c.id, split: "regression", suite: "regression" });
      appendFileSync(dir + "/failures.jsonl", JSON.stringify(row) + "\n");
      if (!source && command !== "ablation") console.log(c.id, row.failures.join(" "), row.error ?? "");
    }
    rows.push(row);
    if (rows.length % 40 === 0) console.log(rows.length + "/" + jobs.length);
  }
  appendFileSync(dir + "/failures.jsonl", "");
  writeFileSync(
    dir + "/candidates.jsonl",
    Array.from(candidates.values(), (c) => JSON.stringify(c)).join("\n") + (candidates.size ? "\n" : ""),
  );
  writeFileSync(dir + "/review.jsonl", reviewTemplate(rows));
  const metrics = aggregate(rows);
  writeFileSync(dir + "/report.html", report(name + " · " + model.id, rows));
  save(dir + "/metrics.json", metrics);
  for (const [v, m] of Object.entries(metrics.groups)) console.log(v, m.passed + "/" + m.n, m.failures);
  console.log(dir + "/report.html");
  if (
    (o.strict && rows.some((r) => !r.pass)) ||
    rows.some((r) => r.failures.includes("Runtime/no-model-turn") || (r.error && r.error !== "CONTENT_BLOCKED"))
  )
    process.exitCode = 1;
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message.replace(/AIza[\w-]+/g, "[redacted]") : "执行失败");
  process.exitCode = 1;
});
