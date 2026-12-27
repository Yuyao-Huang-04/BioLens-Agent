"use client";

import { useState } from "react";
import { getReferenceImages } from "@/lib/reference-images";
import type { FieldGuideEntry } from "@/lib/schema";

type SafeImageProps = {
  src?: string | null;
  fallbackSrc?: string | null | (string | null | undefined)[];
  onUnavailable?: () => void;
  previewSrc?: string;
  alt: string;
  className?: string;
  fallbackLabel?: string;
};

export function isSafeImageFailed(
  src: string | null | undefined,
  failedSrc: string | null,
): boolean {
  const normalized = src?.trim();
  return !normalized || failedSrc === normalized;
}

/**
 * Native <img> wrapper with optional fallback URL and warm gallery placeholder on error.
 * Never uses next/image so external iNaturalist/Wikimedia URLs never fail domain checks.
 */
export function SafeImage({
  src,
  fallbackSrc,
  onUnavailable,
  previewSrc,
  alt,
  className = "",
  fallbackLabel = "暂无参考影像",
}: SafeImageProps) {
  const [failedSrcs, setFailedSrcs] = useState<string[]>([]);
  const sources = [src, ...(Array.isArray(fallbackSrc) ? fallbackSrc : [fallbackSrc])]
    .map(url => url?.trim()).filter((url): url is string => !!url && !failedSrcs.includes(url));
  const activeSrc = sources[0];

  if (!activeSrc) {
    return (
      <div
        className={`flex flex-col items-center justify-center bg-muted text-caption select-none ${className}`}
        role="img"
        aria-label={alt}
      >
        <svg
          viewBox="0 0 48 48"
          className="h-8 w-8 text-pine/35"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
        >
          <path
            d="M24 37c0-8.5-6.5-14-12-16 1.8 7.5 5.5 12.2 12 16Zm0 0c0-10.5 7.5-17 13-19.5-1.8 8.5-5.5 14-13 19.5Z"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M24 37V13" strokeLinecap="round" />
        </svg>
        <span className="mt-1.5 px-2 text-center text-[11px] tracking-wide text-caption">
          {fallbackLabel}
        </span>
      </div>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={activeSrc}
      alt={alt}
      loading="lazy"
      style={previewSrc && previewSrc !== activeSrc && /^data:image\/webp;base64,[\w+/]+=*$/.test(previewSrc)
        ? { backgroundImage: `url("${previewSrc}")`, backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" }
        : undefined}
      onError={() => {
        setFailedSrcs(prev => prev.includes(activeSrc) ? prev : [...prev, activeSrc]);
        if (sources.every(url => url === activeSrc)) onUnavailable?.();
      }}
      className={className}
    />
  );
}

/** Saved specimen images take priority over reviewed reference photos. */
export function GuideCover({ entry, className }: { entry: FieldGuideEntry; className: string }) {
  const id = entry.result.identification;
  const photos = id?.verification ? getReferenceImages(id.verification) : [];
  return <SafeImage src={entry.thumbnails[0]} alt={id?.common_name ?? "图鉴记录"} className={className}
    fallbackSrc={[...entry.thumbnails.slice(1), ...photos.flatMap(image => [image.preview_data_url, image.url])]} />;
}
