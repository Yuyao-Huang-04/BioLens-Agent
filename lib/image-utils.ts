import {
  ALLOWED_IMAGE_MIMES,
  type AllowedImageMime,
  type ChatMessage,
  type IdentifyContext,
  type IdentifyImageInput,
} from "./schema";

export type PreparedPhoto = {
  id: string;
  fileName: string;
  mimeType: AllowedImageMime;
  base64: string;
  previewUrl: string;
  thumbnailDataUrl: string;
  sizeBytes: number;
  hasExifTime: boolean;
  hasExifGps: boolean;
  sourceFile?: File;
  exif?: {
    capturedAt?: string;
    lat?: number;
    lng?: number;
  };
};

const MAX_LONG_EDGE = 1600;
const THUMB_LONG_EDGE = 420;
const TARGET_BASE64_BYTES = 1.85 * 1024 * 1024;

function formatLocalIsoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const tzOffsetMin = -date.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absOffset = Math.abs(tzOffsetMin);
  const tzH = pad(Math.floor(absOffset / 60));
  const tzM = pad(absOffset % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${tzH}:${tzM}`;
}

function generateId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `photo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeExifDate(rawDate: unknown): string | undefined {
  if (rawDate instanceof Date) {
    if (Number.isNaN(rawDate.getTime()) || rawDate.getFullYear() < 1970) {
      return undefined;
    }
    return formatLocalIsoDate(rawDate);
  }
  if (typeof rawDate === "string") {
    const trimmed = rawDate.trim();
    if (!trimmed || /^0{4}(?:[:\-/]0{2}[:\-/]0{2}|\b)/.test(trimmed)) {
      return undefined;
    }
    return trimmed.slice(0, 100);
  }
  return undefined;
}

export function sanitizeExifCoords(coords: unknown): {
  lat?: number;
  lng?: number;
} {
  if (!coords || typeof coords !== "object") return {};
  const { latitude, longitude } = coords as {
    latitude?: unknown;
    longitude?: unknown;
  };
  if (
    typeof latitude === "number" &&
    Number.isFinite(latitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    typeof longitude === "number" &&
    Number.isFinite(longitude) &&
    longitude >= -180 &&
    longitude <= 180 &&
    !(latitude === 0 && longitude === 0)
  ) {
    return {
      lat: Number(latitude.toFixed(5)),
      lng: Number(longitude.toFixed(5)),
    };
  }
  return {};
}

/**
 * Extract EXIF capture time & GPS coordinates safely via `exifr`.
 * Completely wrapped in try/catch so malformed files or missing EXIF never interrupt flow.
 */
export async function extractImageExif(file: File): Promise<{
  capturedAt?: string;
  lat?: number;
  lng?: number;
}> {
  try {
    const exifrModule = await import("exifr");
    const parseFn = exifrModule.default?.parse ?? exifrModule.parse;
    const gpsFn = exifrModule.default?.gps ?? exifrModule.gps;
    const exifrInput: File | ArrayBuffer =
      typeof FileReader === "undefined" ? await file.arrayBuffer() : file;

    let capturedAt: string | undefined;
    if (typeof parseFn === "function") {
      try {
        const data = (await parseFn(exifrInput, {
          pick: ["DateTimeOriginal", "CreateDate", "ModifyDate"],
        })) as
          | {
              DateTimeOriginal?: Date | string;
              CreateDate?: Date | string;
              ModifyDate?: Date | string;
            }
          | null
          | undefined;

        capturedAt =
          sanitizeExifDate(data?.DateTimeOriginal) ??
          sanitizeExifDate(data?.CreateDate) ??
          sanitizeExifDate(data?.ModifyDate);
      } catch {
        // Ignore time tag parse failure
      }
    }

    let lat: number | undefined;
    let lng: number | undefined;
    if (typeof gpsFn === "function") {
      try {
        const coords = await gpsFn(exifrInput);
        const sanitized = sanitizeExifCoords(coords);
        lat = sanitized.lat;
        lng = sanitized.lng;
      } catch {
        // Ignore GPS tag parse failure
      }
    }

    return { capturedAt, lat, lng };
  } catch {
    return {};
  }
}

async function loadImageDrawable(file: File): Promise<{
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fallback to HTMLImageElement below (e.g. certain iOS/HEIC/WebP cases)
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败，请确认文件未损坏。"));
      el.src = objectUrl;
    });

    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function scaledDimensions(
  srcW: number,
  srcH: number,
  maxEdge: number,
): { width: number; height: number } {
  if (srcW <= 0 || srcH <= 0) return { width: 800, height: 600 };
  const longest = Math.max(srcW, srcH);
  if (longest <= maxEdge) {
    return { width: srcW, height: srcH };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  };
}

function dataUrlToBase64AndSize(dataUrl: string): {
  base64: string;
  sizeBytes: number;
} {
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  const sizeBytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  return { base64, sizeBytes };
}

function pickOutputMime(fileMime: string): AllowedImageMime {
  if ((ALLOWED_IMAGE_MIMES as readonly string[]).includes(fileMime)) {
    return fileMime as AllowedImageMime;
  }
  return "image/jpeg";
}

export function extractActualDataUrlMime(
  dataUrl: string,
  fallback: AllowedImageMime,
): AllowedImageMime {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,/i.exec(dataUrl.trim());
  const actual = match?.[1]?.toLowerCase();
  if (actual && (ALLOWED_IMAGE_MIMES as readonly string[]).includes(actual)) {
    return actual as AllowedImageMime;
  }
  return fallback;
}

/**
 * Detect locally whether a photo contains EXIF capture time or GPS coordinates
 * without extracting or retaining the actual metadata values until user consent.
 */
export async function detectImageExifPresence(file: File): Promise<{
  hasTime: boolean;
  hasGps: boolean;
}> {
  const parsed = await extractImageExif(file);
  return {
    hasTime: Boolean(parsed.capturedAt),
    hasGps: typeof parsed.lat === "number" && typeof parsed.lng === "number",
  };
}

/**
 * Compress and normalize user photo client-side so each image is <= 2MB and
 * always encoded in one of image/jpeg | image/png | image/webp.
 * Only reads EXIF metadata when `options?.readExif === true`.
 * When `options?.skipExifDetection === true`, EXIF inspection is bypassed completely.
 */
export async function compressImageFile(
  file: File,
  options?: { readExif?: boolean; skipExifDetection?: boolean },
): Promise<PreparedPhoto> {
  if (file.type && !file.type.startsWith("image/")) {
    throw new Error(`文件 "${file.name}" 不是有效图片格式。`);
  }

  const presence = options?.skipExifDetection
    ? { hasTime: false, hasGps: false }
    : await detectImageExifPresence(file);
  const exif =
    !options?.skipExifDetection &&
    options?.readExif &&
    (presence.hasTime || presence.hasGps)
      ? await extractImageExif(file)
      : undefined;
  const drawable = await loadImageDrawable(file);

  try {
    const mainDims = scaledDimensions(
      drawable.width,
      drawable.height,
      MAX_LONG_EDGE,
    );

    const canvas = document.createElement("canvas");
    canvas.width = mainDims.width;
    canvas.height = mainDims.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("浏览器 Canvas 上下文不可用，无法处理图片。");
    }

    // Choose mime: preserve PNG/WebP if small, otherwise encode JPEG with adaptive quality
    let targetMime: AllowedImageMime = pickOutputMime(file.type);
    let dataUrl = "";

    if (targetMime === "image/png" || targetMime === "image/webp") {
      drawable.draw(ctx, mainDims.width, mainDims.height);
    }

    if (targetMime === "image/png") {
      dataUrl = canvas.toDataURL("image/png");
      if (dataUrlToBase64AndSize(dataUrl).sizeBytes > TARGET_BASE64_BYTES) {
        targetMime = "image/jpeg";
      }
    }

    if (targetMime === "image/webp") {
      dataUrl = canvas.toDataURL("image/webp", 0.85);
      if (dataUrlToBase64AndSize(dataUrl).sizeBytes > TARGET_BASE64_BYTES) {
        dataUrl = canvas.toDataURL("image/webp", 0.72);
      }
      if (dataUrlToBase64AndSize(dataUrl).sizeBytes > TARGET_BASE64_BYTES) {
        targetMime = "image/jpeg";
      }
    }

    if (targetMime === "image/jpeg") {
      // Fill opaque white background so transparent PNG/WebP never flattens to solid black.
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, mainDims.width, mainDims.height);
      drawable.draw(ctx, mainDims.width, mainDims.height);
      for (const quality of [0.85, 0.72, 0.58]) {
        dataUrl = canvas.toDataURL("image/jpeg", quality);
        if (dataUrlToBase64AndSize(dataUrl).sizeBytes <= TARGET_BASE64_BYTES) {
          break;
        }
      }
    }

    const { base64, sizeBytes } = dataUrlToBase64AndSize(dataUrl);
    if (!base64 || sizeBytes === 0) {
      throw new Error(`图片 "${file.name}" 编码失败，请换一张分辨率更低的图片重试。`);
    }
    if (sizeBytes > 2 * 1024 * 1024) {
      throw new Error(`图片 "${file.name}" 压缩后仍超过 2MB，请换一张分辨率更低的图片。`);
    }
    const actualMime = extractActualDataUrlMime(dataUrl, targetMime);

    // Compact thumbnail for idb-keyval local Field Guide storage
    const thumbDims = scaledDimensions(
      drawable.width,
      drawable.height,
      THUMB_LONG_EDGE,
    );
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = thumbDims.width;
    thumbCanvas.height = thumbDims.height;
    const thumbCtx = thumbCanvas.getContext("2d");
    let thumbnailDataUrl = dataUrl;
    if (thumbCtx) {
      thumbCtx.fillStyle = "#FFFFFF";
      thumbCtx.fillRect(0, 0, thumbDims.width, thumbDims.height);
      drawable.draw(thumbCtx, thumbDims.width, thumbDims.height);
      const encodedThumb = thumbCanvas.toDataURL("image/jpeg", 0.72);
      if (dataUrlToBase64AndSize(encodedThumb).sizeBytes > 0) {
        thumbnailDataUrl = encodedThumb;
      }
    }

    return {
      id: generateId(),
      fileName: file.name || "camera-photo.jpg",
      mimeType: actualMime,
      base64,
      previewUrl: dataUrl,
      thumbnailDataUrl,
      sizeBytes,
      hasExifTime: presence.hasTime,
      hasExifGps: presence.hasGps,
      sourceFile:
        !options?.skipExifDetection && (presence.hasTime || presence.hasGps)
          ? file
          : undefined,
      exif,
    };
  } finally {
    drawable.cleanup();
  }
}

/**
 * Compress a photo uploaded inside the chat composer without inspecting,
 * reading, or retaining any EXIF capture time or GPS location metadata.
 * Canvas re-encoding strips embedded EXIF segments from output bytes.
 */
export async function compressChatImageFile(
  file: File,
): Promise<PreparedPhoto> {
  return compressImageFile(file, {
    readExif: false,
    skipExifDetection: true,
  });
}

const STORAGE_CHAT_IMAGE_MAX_EDGE = 640;
const STORAGE_CHAT_IMAGE_BASE64_THRESHOLD = 160_000;

async function shrinkImageForStorage(
  img: IdentifyImageInput,
): Promise<IdentifyImageInput> {
  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    img.data.length <= STORAGE_CHAT_IMAGE_BASE64_THRESHOLD
  ) {
    return img;
  }
  try {
    const loaded = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image decode failed"));
      el.src = `data:${img.mimeType};base64,${img.data}`;
    });
    const dims = scaledDimensions(
      loaded.naturalWidth || loaded.width,
      loaded.naturalHeight || loaded.height,
      STORAGE_CHAT_IMAGE_MAX_EDGE,
    );
    const canvas = document.createElement("canvas");
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return img;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, dims.width, dims.height);
    ctx.drawImage(loaded, 0, 0, dims.width, dims.height);
    const encoded = canvas.toDataURL("image/jpeg", 0.72);
    const { base64, sizeBytes } = dataUrlToBase64AndSize(encoded);
    if (!base64 || sizeBytes === 0 || base64.length >= img.data.length) {
      return img;
    }
    return {
      ...img,
      mimeType: "image/jpeg",
      data: base64,
    };
  } catch {
    return img;
  }
}

/**
 * Downscale large chat-attached photos before persisting into IndexedDB so
 * saved conversations do not exhaust browser storage quota.
 */
export async function compactChatHistoryForStorage(
  messages: ChatMessage[],
): Promise<ChatMessage[]> {
  return Promise.all(
    messages.map(async (msg) => {
      if (!msg.images || msg.images.length === 0) return msg;
      const compacted = await Promise.all(msg.images.map(shrinkImageForStorage));
      return { ...msg, images: compacted };
    }),
  );
}

export function mergePhotoExifContext(
  photos: PreparedPhoto[],
  manualLocationName: string,
  allowExif: boolean = false,
): IdentifyContext | undefined {
  let capturedAt: string | undefined;
  let lat: number | undefined;
  let lng: number | undefined;

  if (allowExif) {
    for (const photo of photos) {
      if (!photo.exif) continue;
      if (!capturedAt && photo.exif.capturedAt) {
        capturedAt = photo.exif.capturedAt;
      }
      if (
        lat === undefined &&
        lng === undefined &&
        typeof photo.exif.lat === "number" &&
        typeof photo.exif.lng === "number"
      ) {
        lat = photo.exif.lat;
        lng = photo.exif.lng;
      }
    }
  }

  const locationName = manualLocationName.trim() || undefined;

  if (!capturedAt && lat === undefined && lng === undefined && !locationName) {
    return undefined;
  }

  return {
    capturedAt,
    lat,
    lng,
    locationName,
  };
}
