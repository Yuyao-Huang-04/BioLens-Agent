"use client";

import { ChevronLeft, ChevronRight, ExternalLink, Images, Maximize2, RefreshCw, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReferenceImage, Verification } from "@/lib/schema";
import { wikimediaFileName } from "@/lib/reference-images";
import { SafeImage } from "./SafeImage";

const issueLabels = {
  search_failed: "图库检索失败",
  not_found: "图库暂无结果",
  load_failed: "图片加载失败",
  review_failed: "图片审核未完成",
  no_match: "暂无匹配照片",
  timeout: "图库响应超时",
} satisfies Record<NonNullable<Verification["reference_issue"]>, string>;

function ReferenceThumbnail({ image, alt, onUnavailable }: {
  image: ReferenceImage; alt: string; onUnavailable?: () => void;
}) {
  return <SafeImage src={image.preview_data_url ?? image.url} fallbackSrc={[image.url, image.original_url]}
    alt={alt} className="h-full w-full object-cover" fallbackLabel="加载失败" onUnavailable={onUnavailable} />;
}

function sourceLabel(image: ReferenceImage) {
  return image.source === "wikipedia" ? "Wikipedia"
    : image.source === "wikimedia_commons" ? "Wikimedia Commons" : "iNaturalist";
}

export function resolveUserPreviewUrls(
  userPreviewUrls?: string[],
  userPreviewUrl?: string,
): string[] {
  const raw =
    userPreviewUrls && userPreviewUrls.length > 0
      ? userPreviewUrls
      : userPreviewUrl
        ? [userPreviewUrl]
        : [];
  return raw
    .map((url) => url.trim())
    .filter(Boolean)
    .slice(0, 3);
}

export function ReferencePhotoStack({
  images,
  speciesName,
  scientificName,
  issue,
  userPreviewUrl,
  userPreviewUrls,
}: {
  images: ReferenceImage[];
  speciesName: string;
  scientificName?: string;
  issue?: Verification["reference_issue"];
  userPreviewUrl?: string;
  userPreviewUrls?: string[];
}) {
  const photos = images.slice(0, 3);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const available = photos.filter(image => !failedUrls.includes(image.url));
  const userPhotos = resolveUserPreviewUrls(userPreviewUrls, userPreviewUrl);
  const [selected, setSelected] = useState<number | null>(null);
  const [userSelected, setUserSelected] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const open = selected !== null;
  const activeIndex = selected !== null ? Math.min(selected, Math.max(0, photos.length - 1)) : 0;
  const activeUserIndex = Math.min(userSelected, Math.max(0, userPhotos.length - 1));
  const photo = photos[activeIndex];
  const activeUserPhoto = userPhotos[activeUserIndex];

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSelected(null);
        return;
      }
      const focusedSide =
        document.activeElement instanceof HTMLElement
          ? document.activeElement.dataset.gallerySide
          : undefined;
      if (event.key === "ArrowRight") {
        if (focusedSide === "user" && userPhotos.length > 1) {
          event.preventDefault();
          setUserSelected((current) => ((Math.min(current, userPhotos.length - 1) + 1 + userPhotos.length) % userPhotos.length));
          return;
        }
        if (photos.length > 1) {
          event.preventDefault();
          setSelected((current) => ((Math.min(current ?? 0, photos.length - 1) + 1 + photos.length) % photos.length));
          return;
        }
      }
      if (event.key === "ArrowLeft") {
        if (focusedSide === "user" && userPhotos.length > 1) {
          event.preventDefault();
          setUserSelected((current) => ((Math.min(current, userPhotos.length - 1) - 1 + userPhotos.length) % userPhotos.length));
          return;
        }
        if (photos.length > 1) {
          event.preventDefault();
          setSelected((current) => ((Math.min(current ?? 0, photos.length - 1) - 1 + photos.length) % photos.length));
          return;
        }
      }
      if (event.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const targets = Array.from(
          dialog.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]"),
        );
        if (!targets.length) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = targets[0];
        const last = targets[targets.length - 1];
        const active = document.activeElement;
        if (!dialog.contains(active) || active === dialog) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [open, photos.length, userPhotos.length]);

  if (!photo || (!available.length && !open)) {
    if (!photo && !issue) return <p className="max-w-32 text-right text-xs text-caption">暂无合适参考图</p>;
    const query = scientificName?.trim() || speciesName;
    return (
      <div className="reference-missing">
        <Images size={19} aria-hidden="true" />
        <span>{photo ? "图片加载失败" : issue && issueLabels[issue]}</span>
        {photo ? (
          <button type="button" onClick={() => setFailedUrls([])}><RefreshCw size={12} />重新加载</button>
        ) : (
          <a href={`https://commons.wikimedia.org/wiki/Special:MediaSearch?type=image&search=${encodeURIComponent(query)}`}
            target="_blank" rel="noopener noreferrer" aria-label={`在 Wikimedia Commons 搜索${query}的图片`}>
            查看图库<ExternalLink size={12} />
          </a>
        )}
      </div>
    );
  }

  const openComparison = () => {
    setUserSelected(0);
    setSelected(photos.indexOf(available[0]));
  };
  const cycle = (delta: number) =>
    setSelected((current) => ((Math.min(current ?? 0, photos.length - 1) + delta + photos.length) % photos.length));
  const cycleUser = (delta: number) =>
    setUserSelected((current) => ((Math.min(current, userPhotos.length - 1) + delta + userPhotos.length) % userPhotos.length));
  const filename = photo.file_name ?? wikimediaFileName(photo.url);
  const creditUrl = filename && photo.source === "wikipedia"
    ? `https://commons.wikimedia.org/wiki/${encodeURIComponent(filename.startsWith("File:") ? filename : `File:${filename}`)}`
    : photo.page_url;
  const hasMultipleUserPhotos = userPhotos.length > 1;

  return (
    <figure className="reference-photo-figure">
      <button type="button" className="reference-photo-stack" data-count={available.length}
        aria-label={`打开${speciesName}实拍与参考图对比`} onClick={openComparison}>
        {available.map((image, index) => (
          <span key={image.url} className={`reference-photo-card reference-photo-card-${index}`} aria-hidden="true">
            <ReferenceThumbnail image={image} alt="" onUnavailable={() => setFailedUrls(urls => [...urls, image.url])} />
            {index === 0 && <span className="reference-photo-expand"><Maximize2 size={12} />{available.length > 1 && available.length}</span>}
          </span>
        ))}
      </button>

      {open && photo && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#101A14]/80 p-3 backdrop-blur-sm sm:p-6"
          onClick={() => setSelected(null)}>
          <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
            className="comparison-dialog subtle-scroll max-h-[94dvh] w-full max-w-5xl overflow-y-auto rounded-3xl bg-canvas p-4 shadow-2xl focus:outline-none sm:p-6"
            onClick={(event) => event.stopPropagation()}>
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h4 id={titleId} className="font-editorial text-lg font-semibold text-ink">{speciesName} · 参考照片</h4>
                <p className="mt-1 text-xs text-secondary">
                  {hasMultipleUserPhotos
                    ? "分别切换实拍样本和参考照片，对比形态细节。"
                    : activeUserPhoto
                      ? "对照实拍样本，查看参考照片的形态细节。"
                      : "查看参考影像及其来源与许可。"}
                </p>
              </div>
              <button ref={closeRef} type="button" onClick={() => setSelected(null)} aria-label="关闭参考照片"
                className="control control-secondary h-10 w-10 shrink-0">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className={`grid gap-4 ${activeUserPhoto ? "sm:grid-cols-2" : ""}`}>
              {activeUserPhoto && (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-surface">
                    <div className="relative">
                      <SafeImage
                        key={activeUserPhoto}
                        src={activeUserPhoto}
                        alt={
                          hasMultipleUserPhotos
                            ? `您的第 ${activeUserIndex + 1} 张实拍样本`
                            : "您的实拍样本"
                        }
                        className="h-[min(48vh,440px)] w-full bg-muted object-contain"
                      />
                      {hasMultipleUserPhotos && (
                        <>
                          <button
                            type="button"
                            data-gallery-side="user"
                            aria-label="上一张实拍样本"
                            onClick={() => cycleUser(-1)}
                            className="absolute top-1/2 left-2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-surface/90 text-pine shadow-sm transition hover:bg-surface"
                          >
                            <ChevronLeft className="h-5 w-5" />
                          </button>
                          <button
                            type="button"
                            data-gallery-side="user"
                            aria-label="下一张实拍样本"
                            onClick={() => cycleUser(1)}
                            className="absolute top-1/2 right-2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-surface/90 text-pine shadow-sm transition hover:bg-surface"
                          >
                            <ChevronRight className="h-5 w-5" />
                          </button>
                        </>
                      )}
                    </div>
                    <div className="px-4 py-3 text-sm">
                      <p className="font-medium text-ink">
                        您的实拍样本
                        {hasMultipleUserPhotos
                          ? ` · ${activeUserIndex + 1}/${userPhotos.length}`
                          : ""}
                      </p>
                    </div>
                  </div>

                  {hasMultipleUserPhotos && (
                    <div className="flex justify-center gap-3" aria-label="选择实拍样本">
                      {userPhotos.map((src, index) => (
                        <button
                          key={`${src.slice(0, 48)}-${index}`}
                          type="button"
                          data-gallery-side="user"
                          aria-label={`切换至第 ${index + 1} 张实拍样本`}
                          aria-pressed={activeUserIndex === index}
                          onClick={() => setUserSelected(index)}
                          className={`h-16 w-16 overflow-hidden rounded-xl border-2 transition ${
                            activeUserIndex === index
                              ? "border-pine ring-2 ring-pine/15"
                              : "border-white opacity-65 hover:opacity-100"
                          }`}
                        >
                          <SafeImage
                            src={src}
                            alt={`实拍样本 ${index + 1}`}
                            className="h-full w-full object-cover"
                          />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-3">
                <div className="flex flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-surface">
                  <div className="relative">
                    <SafeImage
                      key={photo.url}
                      src={photo.url}
                      previewSrc={photo.preview_data_url}
                      fallbackSrc={[photo.original_url, photo.preview_data_url]}
                      fallbackLabel="图片加载失败"
                      alt={`${speciesName} 第 ${activeIndex + 1} 张参考照片`}
                      className="h-[min(48vh,440px)] w-full bg-muted object-contain"
                    />
                    {photos.length > 1 && <>
                      <button type="button" data-gallery-side="reference" aria-label="上一张参考照片" onClick={() => cycle(-1)}
                        className="absolute top-1/2 left-2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-surface/90 text-pine shadow-sm transition hover:bg-surface"><ChevronLeft className="h-5 w-5" /></button>
                      <button type="button" data-gallery-side="reference" aria-label="下一张参考照片" onClick={() => cycle(1)}
                        className="absolute top-1/2 right-2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-surface/90 text-pine shadow-sm transition hover:bg-surface"><ChevronRight className="h-5 w-5" /></button>
                    </>}
                  </div>
                  <div className="space-y-1.5 px-4 py-3 text-sm">
                    <p className="font-medium text-pine">{sourceLabel(photo)} · {activeIndex + 1}/{photos.length}</p>
                    <p className="wrap-break-word text-secondary">{photo.title}</p>
                    {photo.author && <p className="text-xs text-secondary">摄影 / 作者：{photo.author}</p>}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-pine">
                      {photo.license && (photo.license_url
                        ? <a href={photo.license_url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{photo.license}</a>
                        : <span>{photo.license}</span>)}
                      {creditUrl && <a href={creditUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">来源文件与许可 <ExternalLink className="h-3 w-3" /></a>}
                      {photo.original_url && <a href={photo.original_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">查看原图 <ExternalLink className="h-3 w-3" /></a>}
                    </div>
                  </div>
                </div>

                {hasMultipleUserPhotos && photos.length > 1 && (
                  <div className="flex justify-center gap-3" aria-label="选择参考照片">
                    {photos.map((image, index) => (
                      <button
                        key={`${image.url}-${index}`}
                        type="button"
                        data-gallery-side="reference"
                        aria-label={`切换至第 ${index + 1} 张参考照片`}
                        aria-pressed={activeIndex === index}
                        onClick={() => setSelected(index)}
                        className={`h-16 w-16 overflow-hidden rounded-xl border-2 transition ${
                          activeIndex === index
                            ? "border-pine ring-2 ring-pine/15"
                            : "border-white opacity-65 hover:opacity-100"
                        }`}
                      >
                        <ReferenceThumbnail image={image} alt={`参考照片 ${index + 1}`} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
            {!hasMultipleUserPhotos && photos.length > 1 && <div className="mt-4 flex justify-center gap-3" aria-label="选择参考照片">
              {photos.map((image, index) => <button key={`${image.url}-${index}`} type="button" data-gallery-side="reference" aria-label={`切换至第 ${index + 1} 张参考照片`}
                aria-pressed={activeIndex === index} onClick={() => setSelected(index)}
                className={`h-16 w-16 overflow-hidden rounded-xl border-2 transition ${activeIndex === index ? "border-pine ring-2 ring-pine/15" : "border-white opacity-65 hover:opacity-100"}`}>
                <ReferenceThumbnail image={image} alt={`参考照片 ${index + 1}`} />
              </button>)}
            </div>}
          </div>
        </div>, document.body,
      )}
    </figure>
  );
}
