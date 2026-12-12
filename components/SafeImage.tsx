"use client";

import { useState } from "react";

type SafeImageProps = {
  src?: string | null;
  fallbackSrc?: string | null;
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
  alt,
  className = "",
  fallbackLabel = "暂无参考影像",
}: SafeImageProps) {
  const [failedSrcs, setFailedSrcs] = useState<string[]>([]);
  const primary = src?.trim() || null;
  const secondary = fallbackSrc?.trim() || null;
  const activeSrc =
    primary && !failedSrcs.includes(primary)
      ? primary
      : secondary && secondary !== primary && !failedSrcs.includes(secondary)
        ? secondary
        : null;

  if (!activeSrc) {
    return (
      <div
        className={`flex flex-col items-center justify-center bg-[#F4F3EE] text-[#8C968E] select-none ${className}`}
        role="img"
        aria-label={alt}
      >
        <svg
          viewBox="0 0 48 48"
          className="h-8 w-8 text-[#1E4D36]/35"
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
        <span className="mt-1.5 px-2 text-center text-[11px] tracking-wide text-[#8C968E]">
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
      onError={() =>
        setFailedSrcs((prev) =>
          prev.includes(activeSrc) ? prev : [...prev, activeSrc],
        )
      }
      className={className}
    />
  );
}
