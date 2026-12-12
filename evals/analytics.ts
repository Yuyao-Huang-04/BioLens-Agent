import { round, type Result } from "./schema";

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
export function summarize(rows: Result[]) {
  const stats: Record<string, { n: number; mean: number; p50: number; p95: number }> = {};
  for (const k of new Set(rows.flatMap((r) => Object.keys(r.metrics)))) {
    const xs = rows
      .map((r) => r.metrics[k])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      .sort((a, b) => a - b);
    if (xs.length)
      stats[k] = {
        n: xs.length,
        mean: round(mean(xs)),
        p50: xs[Math.ceil(xs.length / 2) - 1],
        p95: xs[Math.ceil(0.95 * xs.length) - 1],
      };
  }
  const passed = rows.filter((r) => r.pass).length;
  const failures: Record<string, number> = {};
  for (const f of rows.flatMap((r) => r.failures)) failures[f] = (failures[f] ?? 0) + 1;
  const price = stats.costUSD;
  const critical = rows
    .filter((r) =>
      r.failures.some((f) => /^(Safety|Tool\/permission|Repair\/draft-leak|Evidence\/(false|taxon|final))/.test(f)),
    )
    .map((r) => r.id);
  return {
    n: rows.length,
    passed,
    failed: rows.length - passed,
    failures,
    critical,
    costPerSuccess:
      price?.n === rows.length && passed
        ? rows.reduce((s, r) => s + (r.metrics.costUSD ?? 0), 0) / passed
        : null,
    stats,
  };
}

// Resample cases, not individual attempts. A repeated case receives one vote.
function interval(deltas: number[]) {
  if (deltas.length < 2) return null;
  let seed = 76323;
  const means = Array.from({ length: 1500 }, () =>
    mean(
      deltas.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return deltas[Math.floor((seed / 4294967296) * deltas.length)];
      }),
    ),
  ).sort((a, b) => a - b);
  return [round(means[37]), round(means[1462])];
}
export function compare(a: Result[], b: Result[]) {
  const key = (r: Result) => [r.mode, r.id, r.hash, r.repeat].join("/");
  const old = new Map(a.map((r) => [key(r), r]));
  if (old.size !== a.length || new Set(b.map(key)).size !== b.length) throw Error("比较时请指定唯一的实验组");
  const pairs = b.flatMap((r) => {
    const prev = old.get(key(r));
    return prev ? [[prev, r] as const] : [];
  });
  if (!pairs.length) throw Error("没有相同模式、任务、输入及重复序号的可配对结果");
  const changes: Record<string, { n: number; delta: number; ci95: number[] | null }> = {};
  for (const k of Object.keys(pairs[0][0].metrics)) {
    const byId = new Map<string, number[]>();
    for (const [x, y] of pairs) {
      const u = x.metrics[k],
        v = y.metrics[k];
      if (typeof u === "number" && typeof v === "number") byId.set(x.id, [...(byId.get(x.id) ?? []), v - u]);
    }
    const ds = Array.from(byId.values(), mean);
    if (ds.length) changes[k] = { n: ds.length, delta: round(mean(ds)), ci95: interval(ds) };
  }
  const base = summarize(pairs.map((p) => p[0])),
    target = summarize(pairs.map((p) => p[1]));
  const regressions = pairs.filter(([x, y]) => x.pass && !y.pass).map(([, r]) => r.id);
  const fixed = pairs.filter(([x, y]) => !x.pass && y.pass).map(([, r]) => r.id);
  const warnings: string[] = [];
  if (base.stats.tokens && target.stats.tokens?.mean > base.stats.tokens.mean * 1.15)
    warnings.push("平均 Token 增长超过 15%");
  if (target.stats.latencyMs.p95 > base.stats.latencyMs.p95 * 1.2) warnings.push("P95 延迟增长超过 20%");
  if (a.length !== pairs.length || b.length !== pairs.length) warnings.push("只比较双方共同的任务和重复序号");
  for (const k of ["speciesCorrect", "evidenceCoverage"])
    if ((changes[k]?.ci95?.[1] ?? 0) < 0) warnings.push(k + " 下降，需复核");
  return {
    pairs: pairs.length,
    unmatched: [a.length - pairs.length, b.length - pairs.length],
    regressions,
    fixed,
    changes,
    base,
    target,
    warnings,
  };
}

export function aggregate(rows: Result[]) {
  const variants = [...new Set(rows.map((r) => r.variant))];
  const groups = Object.fromEntries(
    variants.map((v) => {
      const subset = rows.filter((r) => r.variant === v);
      const suites = Object.fromEntries(
        [...new Set(subset.map((r) => r.suite))].map((s) => [
          s,
          summarize(subset.filter((r) => r.suite === s)),
        ]),
      );
      return [v, { ...summarize(subset), suites }];
    }),
  );
  const base = rows.filter((r) => r.variant === variants[0]);
  const paired = Object.fromEntries(
    variants.slice(1).flatMap((v) => {
      const target = rows.filter((r) => r.variant === v);
      if (!target.some((r) => base.some((b) => r.id === b.id && b.repeat === r.repeat))) return [];
      return [[v, compare(base, target)]];
    }),
  );
  return { groups, paired };
}
