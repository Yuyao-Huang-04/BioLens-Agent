import type { ReferenceImage, Verification } from "./schema";

/** Match the original file across Wikimedia thumbnail widths and URL hosts. */
export function wikimediaFileName(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)wikimedia\.org$/.test(parsed.hostname)) return undefined;
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (!parts.includes("commons")) return undefined;
    const thumb = parts.indexOf("thumb");
    const file = thumb >= 0 ? parts[thumb + 3] : parts.at(-1);
    return file ? decodeURIComponent(file).replace(/_/g, " ") : undefined;
  } catch {
    return undefined;
  }
}

export function referenceImageKey(image: Pick<ReferenceImage, "url" | "file_name">): string {
  const name = image.file_name ?? wikimediaFileName(image.url);
  if (name) return `file:${name.replace(/^File:/i, "").replace(/_/g, " ").toLowerCase().trim()}`;
  try {
    const url = new URL(image.url);
    return `${url.origin}${url.pathname}`;
  } catch {
    return image.url;
  }
}

export function uniqueReferenceImages(images: ReferenceImage[], limit = 3): ReferenceImage[] {
  const seen = new Set<string>();
  return images.filter((image) => {
    const key = referenceImageKey(image);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}

/** Older saved reports retain their single-image presentation as a one-card gallery. */
export function getReferenceImages(verification: Verification): ReferenceImage[] {
  if (verification.reference_images?.length) return verification.reference_images;
  if (!verification.reference_image_url) return [];
  return [{
    url: verification.reference_image_url,
    title: verification.reference_title ?? "参考照片",
    source: verification.reference_source ?? "inaturalist",
    page_url: verification.reference_source === "wikipedia" ? verification.wikipedia_url
      : verification.taxon_id ? `https://www.inaturalist.org/taxa/${verification.taxon_id}` : undefined,
  }];
}
