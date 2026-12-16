import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { MAX_IMAGE_BYTES, type AllowedImageMime } from "../lib/schema";
import { hash, root } from "./config";

export const EVAL_IMAGE_PREP_VERSION = "eval-image-prep-v1";
const MAX_REL_PATH_LENGTH = 240;
const MAX_SUBDIR_DEPTH = 5;
const ALLOWED_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const DIR_SEGMENT_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u;
const FILE_SEGMENT_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*\.(jpg|jpeg|png|webp)$/iu;

export interface EvalImageInfo {
  name: string;
  originalPath: string;
  effectivePath: string;
  mimeType: AllowedImageMime;
  preprocessed: boolean;
  originalHash: string;
  effectiveHash: string;
  originalBytes: number;
  effectiveBytes: number;
  originalWidth?: number;
  originalHeight?: number;
  originalOrientation?: number;
  effectiveWidth?: number;
  effectiveHeight?: number;
  recipe?: string;
}

export interface EvalImageOptions {
  materialsRoot?: string;
  imagesDir?: string;
  preparedDir?: string;
  maxBytes?: number;
}

interface PreparedEntry {
  version: string;
  name: string;
  originalHash: string;
  effectiveHash: string;
  originalBytes: number;
  effectiveBytes: number;
  mimeType: AllowedImageMime;
  effectiveRelName: string;
  originalWidth?: number;
  originalHeight?: number;
  originalOrientation?: number;
  effectiveWidth?: number;
  effectiveHeight?: number;
  recipe: string;
}

interface PreparedManifest {
  version: string;
  entries: Record<string, PreparedEntry>;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function toRepoRelative(absPath: string): string {
  const cwdReal = existsSync(process.cwd()) ? realpathSync(process.cwd()) : process.cwd();
  const targetReal = existsSync(absPath) ? realpathSync(absPath) : path.resolve(absPath);
  const rel = path.relative(cwdReal, targetReal);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return toPosix(rel);
  }
  return toPosix(targetReal);
}

export function isSafeImageRelPath(raw: string): boolean {
  if (typeof raw !== "string" || !raw.length || raw.length > MAX_REL_PATH_LENGTH) {
    return false;
  }
  if (raw.includes("\\") || raw.includes(":") || raw.includes("\0") || /[\p{Cc}]/u.test(raw)) {
    return false;
  }
  if (raw.startsWith("/") || raw.endsWith("/") || raw.includes("//")) {
    return false;
  }
  const segments = raw.split("/");
  if (segments.length < 1 || segments.length - 1 > MAX_SUBDIR_DEPTH) {
    return false;
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || seg !== seg.trim()) {
      return false;
    }
    const isFile = i === segments.length - 1;
    if (isFile) {
      if (!FILE_SEGMENT_RE.test(seg)) return false;
      const dot = seg.lastIndexOf(".");
      const stem = seg.slice(0, dot);
      const ext = seg.slice(dot + 1).toLowerCase();
      if (!stem || !ALLOWED_EXTS.has(ext) || stem.endsWith(".")) return false;
    } else if (!DIR_SEGMENT_RE.test(seg) || seg.endsWith(".")) {
      return false;
    }
  }
  return true;
}

export function assertSafeImageRelPath(raw: string): string {
  if (!isSafeImageRelPath(raw)) {
    throw new Error(`Invalid evaluation image path: ${raw}`);
  }
  return raw;
}

export const evalImagePathSchema = z
  .string()
  .refine(isSafeImageRelPath, "非法图片相对路径：仅允许平铺文件名或分类相对子目录（jpg/jpeg/png/webp），禁止路径穿越与绝对路径。");

export function encodeRelPathSegments(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function reportImageHref(repoRelPath: string): string {
  return "../../" + encodeRelPathSegments(repoRelPath.replace(/^\/+/, ""));
}

function getDirs(opts?: EvalImageOptions) {
  const materialsRoot = opts?.materialsRoot ?? root;
  const imagesDir = path.resolve(opts?.imagesDir ?? path.join(materialsRoot, "images"));
  const preparedDir = path.resolve(opts?.preparedDir ?? path.join(materialsRoot, "prepared-images"));
  const maxBytes = opts?.maxBytes ?? MAX_IMAGE_BYTES;
  return { imagesDir, preparedDir, maxBytes };
}

function assertInsideDir(baseDir: string, targetPath: string, label: string): void {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes ${label} directory: ${targetPath}`);
  }
}

export function resolveSafeOriginalImagePath(name: string, opts?: EvalImageOptions): string {
  const safeName = assertSafeImageRelPath(name);
  const { imagesDir } = getDirs(opts);
  const segments = safeName.split("/");
  const candidate = path.resolve(imagesDir, ...segments);
  assertInsideDir(imagesDir, candidate, "images");
  if (!existsSync(candidate)) {
    throw new Error(`Evaluation image not found: ${safeName}`);
  }
  const st = statSync(candidate);
  if (!st.isFile()) {
    throw new Error(`Evaluation image path is not a regular file: ${safeName}`);
  }
  const realBase = realpathSync(imagesDir);
  const realTarget = realpathSync(candidate);
  assertInsideDir(realBase, realTarget, "images realpath");
  return realTarget;
}

export function detectImageMime(bytes: Buffer): AllowedImageMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function extForMime(mime: AllowedImageMime, preferredExt: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return preferredExt === "jpeg" ? "jpeg" : "jpg";
}

function replaceExt(relName: string, newExt: string): string {
  const dot = relName.lastIndexOf(".");
  return `${dot === -1 ? relName : relName.slice(0, dot)}.${newExt}`;
}

function manifestPathFor(preparedDir: string): string {
  return path.join(preparedDir, "manifest.json");
}

function readPreparedManifest(preparedDir: string): PreparedManifest {
  const file = manifestPathFor(preparedDir);
  if (!existsSync(file)) {
    return { version: EVAL_IMAGE_PREP_VERSION, entries: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PreparedManifest>;
    if (parsed.version !== EVAL_IMAGE_PREP_VERSION || !parsed.entries || typeof parsed.entries !== "object") {
      return { version: EVAL_IMAGE_PREP_VERSION, entries: {} };
    }
    return { version: EVAL_IMAGE_PREP_VERSION, entries: { ...parsed.entries } };
  } catch {
    return { version: EVAL_IMAGE_PREP_VERSION, entries: {} };
  }
}

function atomicWriteFile(filePath: string, data: Buffer | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, data);
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function writePreparedManifest(preparedDir: string, manifest: PreparedManifest): void {
  const sortedEntries = Object.fromEntries(
    Object.entries(manifest.entries).sort(([a], [b]) => a.localeCompare(b)),
  );
  atomicWriteFile(
    manifestPathFor(preparedDir),
    JSON.stringify({ version: EVAL_IMAGE_PREP_VERSION, entries: sortedEntries }, null, 2) + "\n",
  );
}

function tryReadCachedPrepared(
  name: string,
  originalPath: string,
  originalHash: string,
  originalBytes: number,
  preparedDir: string,
  maxBytes: number,
): { bytes: Buffer; info: EvalImageInfo } | null {
  const manifest = readPreparedManifest(preparedDir);
  const entry = manifest.entries[name];
  if (!entry || entry.version !== EVAL_IMAGE_PREP_VERSION || entry.originalHash !== originalHash) {
    return null;
  }
  if (!isSafeImageRelPath(entry.effectiveRelName)) return null;
  const target = path.resolve(preparedDir, ...entry.effectiveRelName.split("/"));
  try {
    assertInsideDir(preparedDir, target, "prepared-images");
    if (!existsSync(target) || !statSync(target).isFile()) return null;
    const realPreparedBase = realpathSync(preparedDir);
    const realTarget = realpathSync(target);
    assertInsideDir(realPreparedBase, realTarget, "prepared-images realpath");
    const bytes = readFileSync(realTarget);
    if (bytes.byteLength > maxBytes) return null;
    const actualHash = hash(bytes);
    if (actualHash !== entry.effectiveHash) return null;
    const detected = detectImageMime(bytes);
    if (!detected || detected !== entry.mimeType) return null;
    return {
      bytes,
      info: {
        name,
        originalPath: toRepoRelative(originalPath),
        effectivePath: toRepoRelative(realTarget),
        mimeType: detected,
        preprocessed: true,
        originalHash,
        effectiveHash: actualHash,
        originalBytes,
        effectiveBytes: bytes.byteLength,
        originalWidth: entry.originalWidth,
        originalHeight: entry.originalHeight,
        originalOrientation: entry.originalOrientation,
        effectiveWidth: entry.effectiveWidth,
        effectiveHeight: entry.effectiveHeight,
        recipe: entry.recipe,
      },
    };
  } catch {
    return null;
  }
}

async function encodeOversizedDeterministic(
  rawBytes: Buffer,
  sourceMime: AllowedImageMime,
  maxBytes: number,
): Promise<{
  bytes: Buffer;
  mimeType: AllowedImageMime;
  originalWidth?: number;
  originalHeight?: number;
  originalOrientation?: number;
  effectiveWidth: number;
  effectiveHeight: number;
  recipe: string;
}> {
  const meta = await sharp(rawBytes, { failOn: "error" }).metadata();
  const hasAlpha = Boolean(meta.hasAlpha);

  const tryPipeline = async (
    maxEdge: number | null,
    format: AllowedImageMime,
    opts: { quality?: number; chromaSubsampling?: "4:4:4" | "4:2:0"; label: string },
  ) => {
    let pipeline = sharp(rawBytes, { failOn: "error" }).rotate();
    if (maxEdge !== null) {
      pipeline = pipeline.resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true,
      });
    }
    if (format === "image/jpeg") {
      if (hasAlpha) {
        pipeline = pipeline.flatten({ background: "#ffffff" });
      }
      pipeline = pipeline.jpeg({
        quality: opts.quality ?? 90,
        mozjpeg: true,
        chromaSubsampling: opts.chromaSubsampling ?? "4:2:0",
      });
    } else if (format === "image/webp") {
      pipeline = pipeline.webp({
        quality: opts.quality ?? 88,
        effort: 6,
      });
    } else {
      pipeline = pipeline.png({
        compressionLevel: 9,
        adaptiveFiltering: true,
      });
    }
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    if (data.byteLength <= maxBytes) {
      return {
        bytes: data,
        mimeType: format,
        originalWidth: meta.width,
        originalHeight: meta.height,
        originalOrientation: meta.orientation,
        effectiveWidth: info.width,
        effectiveHeight: info.height,
        recipe: `${EVAL_IMAGE_PREP_VERSION}:${opts.label}`,
      };
    }
    return null;
  };

  // Strategy 1: Preserve native format and full resolution first to keep taxonomic detail.
  if (sourceMime === "image/png") {
    const lossless = await tryPipeline(null, "image/png", { label: "png:orig:c9" });
    if (lossless) return lossless;
    if (hasAlpha) {
      for (const quality of [94, 90, 86, 82, 76]) {
        const hit = await tryPipeline(null, "image/webp", { quality, label: `webp:orig:q${quality}` });
        if (hit) return hit;
      }
      for (const maxEdge of [2048, 1600, 1280, 1024, 800]) {
        for (const quality of [90, 84, 78, 72]) {
          const hit = await tryPipeline(maxEdge, "image/webp", {
            quality,
            label: `webp:max${maxEdge}:q${quality}`,
          });
          if (hit) return hit;
        }
      }
    }
  } else if (sourceMime === "image/webp") {
    for (const quality of [94, 90, 86, 82, 78]) {
      const hit = await tryPipeline(null, "image/webp", { quality, label: `webp:orig:q${quality}` });
      if (hit) return hit;
    }
    for (const maxEdge of [2048, 1600, 1280, 1024, 800]) {
      for (const quality of [88, 82, 76, 70]) {
        const hit = await tryPipeline(maxEdge, "image/webp", {
          quality,
          label: `webp:max${maxEdge}:q${quality}`,
        });
        if (hit) return hit;
      }
    }
  }

  // Strategy 2: High-detail JPEG at full resolution (4:4:4 chroma first, then 4:2:0).
  for (const quality of [95, 92, 90, 88]) {
    const hit = await tryPipeline(null, "image/jpeg", {
      quality,
      chromaSubsampling: "4:4:4",
      label: `jpeg:orig:q${quality}:444`,
    });
    if (hit) return hit;
  }
  for (const quality of [94, 92, 90, 88, 85, 82, 78]) {
    const hit = await tryPipeline(null, "image/jpeg", {
      quality,
      chromaSubsampling: "4:2:0",
      label: `jpeg:orig:q${quality}:420`,
    });
    if (hit) return hit;
  }

  // Strategy 3: Aspect-preserving gradual downscale for very large high-entropy images.
  for (const maxEdge of [2048, 1600, 1280, 1024, 800, 640, 480, 320]) {
    for (const quality of [90, 85, 80, 75, 70, 62, 55]) {
      const hit = await tryPipeline(maxEdge, "image/jpeg", {
        quality,
        chromaSubsampling: "4:2:0",
        label: `jpeg:max${maxEdge}:q${quality}:420`,
      });
      if (hit) return hit;
    }
  }

  throw new Error(`Unable to fit evaluation image within ${maxBytes} bytes`);
}

export async function prepareEvalImage(
  name: string,
  opts?: EvalImageOptions,
): Promise<{ bytes: Buffer; info: EvalImageInfo }> {
  const safeName = assertSafeImageRelPath(name);
  const { preparedDir, maxBytes } = getDirs(opts);
  const originalPath = resolveSafeOriginalImagePath(safeName, opts);
  const rawBytes = readFileSync(originalPath);
  const detectedMime = detectImageMime(rawBytes);
  if (!detectedMime) {
    throw new Error(`Unsupported or corrupted image bytes: ${safeName}`);
  }
  const originalHash = hash(rawBytes);

  if (rawBytes.byteLength <= maxBytes) {
    const meta = await sharp(rawBytes, { failOn: "error" }).metadata();
    const repoRel = toRepoRelative(originalPath);
    return {
      bytes: rawBytes,
      info: {
        name: safeName,
        originalPath: repoRel,
        effectivePath: repoRel,
        mimeType: detectedMime,
        preprocessed: false,
        originalHash,
        effectiveHash: originalHash,
        originalBytes: rawBytes.byteLength,
        effectiveBytes: rawBytes.byteLength,
        originalWidth: meta.width,
        originalHeight: meta.height,
        originalOrientation: meta.orientation,
        effectiveWidth: meta.width,
        effectiveHeight: meta.height,
      },
    };
  }

  const cached = tryReadCachedPrepared(
    safeName,
    originalPath,
    originalHash,
    rawBytes.byteLength,
    preparedDir,
    maxBytes,
  );
  if (cached) return cached;

  const encoded = await encodeOversizedDeterministic(rawBytes, detectedMime, maxBytes);
  const preferredExt = safeName.split(".").pop()?.toLowerCase() ?? "jpg";
  const effectiveRelName = replaceExt(safeName, extForMime(encoded.mimeType, preferredExt));
  assertSafeImageRelPath(effectiveRelName);
  const outPath = path.resolve(preparedDir, ...effectiveRelName.split("/"));
  assertInsideDir(preparedDir, outPath, "prepared-images");

  atomicWriteFile(outPath, encoded.bytes);
  const realOutPath = realpathSync(outPath);
  const effectiveHash = hash(encoded.bytes);

  const manifest = readPreparedManifest(preparedDir);
  manifest.entries[safeName] = {
    version: EVAL_IMAGE_PREP_VERSION,
    name: safeName,
    originalHash,
    effectiveHash,
    originalBytes: rawBytes.byteLength,
    effectiveBytes: encoded.bytes.byteLength,
    mimeType: encoded.mimeType,
    effectiveRelName,
    originalWidth: encoded.originalWidth,
    originalHeight: encoded.originalHeight,
    originalOrientation: encoded.originalOrientation,
    effectiveWidth: encoded.effectiveWidth,
    effectiveHeight: encoded.effectiveHeight,
    recipe: encoded.recipe,
  };
  writePreparedManifest(preparedDir, manifest);

  return {
    bytes: encoded.bytes,
    info: {
      name: safeName,
      originalPath: toRepoRelative(originalPath),
      effectivePath: toRepoRelative(realOutPath),
      mimeType: encoded.mimeType,
      preprocessed: true,
      originalHash,
      effectiveHash,
      originalBytes: rawBytes.byteLength,
      effectiveBytes: encoded.bytes.byteLength,
      originalWidth: encoded.originalWidth,
      originalHeight: encoded.originalHeight,
      originalOrientation: encoded.originalOrientation,
      effectiveWidth: encoded.effectiveWidth,
      effectiveHeight: encoded.effectiveHeight,
      recipe: encoded.recipe,
    },
  };
}

export async function prepareEvalImages(
  names: Iterable<string>,
  opts?: EvalImageOptions,
): Promise<Map<string, EvalImageInfo>> {
  const unique = [...new Set(names)];
  const results = new Map<string, EvalImageInfo>();
  for (const name of unique) {
    const { info } = await prepareEvalImage(name, opts);
    results.set(name, info);
  }
  return results;
}

function invokePrepareSubprocessSync(name: string, opts?: EvalImageOptions): void {
  const { imagesDir, preparedDir, maxBytes } = getDirs(opts);
  const payload = JSON.stringify({ name, imagesDir, preparedDir, maxBytes });
  const scriptPath = path.resolve("evaluation/images.ts");
  execFileSync(process.execPath, ["--import", "tsx", scriptPath, "--prepare-one", payload], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function loadEvalImageSync(
  name: string,
  opts?: EvalImageOptions,
): { bytes: Buffer; info: EvalImageInfo } {
  const safeName = assertSafeImageRelPath(name);
  const { preparedDir, maxBytes } = getDirs(opts);
  const originalPath = resolveSafeOriginalImagePath(safeName, opts);
  const rawBytes = readFileSync(originalPath);
  const detectedMime = detectImageMime(rawBytes);
  if (!detectedMime) {
    throw new Error(`Unsupported or corrupted image bytes: ${safeName}`);
  }
  const originalHash = hash(rawBytes);

  if (rawBytes.byteLength <= maxBytes) {
    const repoRel = toRepoRelative(originalPath);
    return {
      bytes: rawBytes,
      info: {
        name: safeName,
        originalPath: repoRel,
        effectivePath: repoRel,
        mimeType: detectedMime,
        preprocessed: false,
        originalHash,
        effectiveHash: originalHash,
        originalBytes: rawBytes.byteLength,
        effectiveBytes: rawBytes.byteLength,
      },
    };
  }

  let cached = tryReadCachedPrepared(
    safeName,
    originalPath,
    originalHash,
    rawBytes.byteLength,
    preparedDir,
    maxBytes,
  );
  if (!cached) {
    invokePrepareSubprocessSync(safeName, opts);
    cached = tryReadCachedPrepared(
      safeName,
      originalPath,
      originalHash,
      rawBytes.byteLength,
      preparedDir,
      maxBytes,
    );
  }
  if (!cached) {
    throw new Error(`Failed to materialize prepared evaluation image: ${safeName}`);
  }
  return cached;
}

export function listMaterialImagePaths(opts?: EvalImageOptions): string[] {
  const { imagesDir } = getDirs(opts);
  if (!existsSync(imagesDir)) return [];
  const found: string[] = [];
  const walk = (dir: string, prefix: string[]) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = [...prefix, entry.name];
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, next);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const rel = next.join("/");
        if (isSafeImageRelPath(rel)) {
          found.push(rel);
        } else {
          throw new Error(`Unsafe material image path found: ${rel}`);
        }
      }
    }
  };
  walk(imagesDir, []);
  return found;
}

export async function preflightMaterialImages(opts?: EvalImageOptions): Promise<EvalImageInfo[]> {
  const names = listMaterialImagePaths(opts);
  const infos: EvalImageInfo[] = [];
  for (const name of names) {
    const { info } = await prepareEvalImage(name, opts);
    infos.push(info);
  }
  return infos;
}

if (process.argv.includes("--prepare-one")) {
  const idx = process.argv.indexOf("--prepare-one");
  const arg = process.argv[idx + 1];
  if (arg) {
    const parsed = JSON.parse(arg) as {
      name: string;
      imagesDir: string;
      preparedDir: string;
      maxBytes: number;
    };
    prepareEvalImage(parsed.name, {
      imagesDir: parsed.imagesDir,
      preparedDir: parsed.preparedDir,
      maxBytes: parsed.maxBytes,
    }).catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  }
}
