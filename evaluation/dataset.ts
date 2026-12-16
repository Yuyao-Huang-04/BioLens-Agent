import { existsSync, readFileSync, readdirSync } from "node:fs";
import { hash, quotas } from "./config";
import {
  loadEvalImageSync,
  prepareEvalImages,
  type EvalImageInfo,
  type EvalImageOptions,
} from "./images";
import { sample, type Sample } from "./schema";

export function photoWithInfo(name: string, opts?: EvalImageOptions) {
  const { bytes, info } = loadEvalImageSync(name, opts);
  return {
    mimeType: info.mimeType,
    data: bytes.toString("base64"),
    info,
  };
}

export function photo(name: string, opts?: EvalImageOptions) {
  const { mimeType, data } = photoWithInfo(name, opts);
  return { mimeType, data };
}

export function sampleImages(c: Sample, opts?: EvalImageOptions): EvalImageInfo[] {
  const seen = new Map<string, EvalImageInfo>();
  for (const s of c.steps) {
    for (const name of s.images) {
      if (!seen.has(name)) {
        seen.set(name, loadEvalImageSync(name, opts).info);
      }
    }
  }
  return [...seen.values()];
}

export async function prepareSampleImages(samples: Sample[], opts?: EvalImageOptions) {
  const names = samples.flatMap((c) => c.steps.flatMap((s) => s.images));
  return prepareEvalImages(names, opts);
}

export function fingerprint(c: Sample, opts?: EvalImageOptions) {
  return hash(
    JSON.stringify([
      c,
      c.steps.flatMap((s) =>
        s.images.map((n) => {
          const { info } = loadEvalImageSync(n, opts);
          return {
            name: info.name,
            originalHash: info.originalHash,
            effectiveHash: info.effectiveHash,
          };
        }),
      ),
    ]),
  );
}

export function loadCases(builtin = false, opts?: EvalImageOptions) {
  const path = builtin ? "evaluation/scenarios" : "evaluation/benchmarks/local";
  if (!existsSync(path)) throw Error("待整理用户材料并生成 " + path + "/*.jsonl");
  const rows = readdirSync(path)
    .filter((x) => x.endsWith(".jsonl"))
    .sort()
    .flatMap((f) =>
      readFileSync(path + "/" + f, "utf8")
        .split(/\r?\n/)
        .filter((s) => s.trim())
        .map((s) => sample.parse(JSON.parse(s.trim()))),
    );
  const seen = new Set<string>(),
    splits = new Map<string, string>();
  for (const c of rows) {
    if (seen.has(c.id)) throw Error("重复案例 " + c.id);
    seen.add(c.id);
    for (const s of c.steps) {
      if (s.action === "identify" && !s.images.length && !c.offlineOnly) {
        throw Error("缺少原图 " + c.id);
      }
      if (s.action === "chat" && !s.question.trim()) {
        throw Error("缺少问题 " + c.id);
      }
    }
    const imageKeys = c.steps.flatMap((s) =>
      s.images.flatMap((n) => {
        const { info } = loadEvalImageSync(n, opts);
        return [`image-orig:${info.originalHash}`, `image-eval:${info.effectiveHash}`];
      }),
    );
    for (const k of ["group:" + c.group, ...imageKeys]) {
      if (splits.has(k) && splits.get(k) !== c.split) {
        throw Error("观察记录或图片跨集合 " + c.id);
      }
      splits.set(k, c.split);
    }
  }
  return rows;
}

export function coverage(rows: Sample[]) {
  return Object.entries(quotas).map(([suite, planned]) => {
    const list = rows.filter((c) => c.suite === suite);
    return {
      suite,
      planned,
      actual: list.length,
      test: list.filter((c) => c.split === "test").length,
    };
  });
}
