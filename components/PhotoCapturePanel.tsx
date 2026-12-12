"use client";

import {
  Camera,
  ImagePlus,
  Loader2,
  MapPin,
  Plus,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  compressImageFile,
  extractImageExif,
  mergePhotoExifContext,
  type PreparedPhoto,
} from "@/lib/image-utils";
import {
  MAX_IMAGES,
  type MockScenario,
  type PreviousAnalysis,
} from "@/lib/schema";
import { SafeImage } from "./SafeImage";

type PhotoCapturePanelProps = {
  photos: PreparedPhoto[];
  onPhotosChange: React.Dispatch<React.SetStateAction<PreparedPhoto[]>>;
  allowExif: boolean;
  onAllowExifChange: (checked: boolean) => void;
  userNote: string;
  onUserNoteChange: (val: string) => void;
  locationName: string;
  onLocationNameChange: (val: string) => void;
  previousAnalysis: PreviousAnalysis | null;
  allowAdditionalPhotos: boolean;
  mockMode: boolean;
  mockScenario: MockScenario;
  onMockScenarioChange: (scenario: MockScenario) => void;
  isIdentifying: boolean;
  isLocked: boolean;
  onSubmit: () => void;
  onResetAll: () => void;
  compact?: boolean;
};

export function PhotoCapturePanel({
  photos,
  onPhotosChange,
  allowExif,
  onAllowExifChange,
  userNote,
  onUserNoteChange,
  locationName,
  onLocationNameChange,
  previousAnalysis,
  allowAdditionalPhotos,
  mockMode,
  mockScenario,
  onMockScenarioChange,
  isIdentifying,
  isLocked,
  onSubmit,
  onResetAll,
  compact = false,
}: PhotoCapturePanelProps) {
  const panelRef = useRef<HTMLElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);

  const [isProcessingFiles, setIsProcessingFiles] = useState(false);
  const [isReadingExif, setIsReadingExif] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [localWarning, setLocalWarning] = useState<string | null>(null);
  const isCaptureDisabled = isIdentifying || isLocked;
  const showAddPhotoButton =
    allowAdditionalPhotos && !isCaptureDisabled && photos.length < MAX_IMAGES;

  const captureGenRef = useRef(0);
  const allowExifRef = useRef(allowExif);
  const isCaptureDisabledRef = useRef(isCaptureDisabled);
  const unmountedRef = useRef(false);

  useEffect(() => {
    allowExifRef.current = allowExif;
  }, [allowExif]);

  useEffect(() => {
    isCaptureDisabledRef.current = isCaptureDisabled;
    if (isCaptureDisabled) {
      captureGenRef.current += 1;
    }
  }, [isCaptureDisabled]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      captureGenRef.current += 1;
    };
  }, []);

  const handleFiles = useCallback(
    async (fileList: FileList | File[]) => {
      if (isCaptureDisabled || isProcessingFiles) return;
      if (photos.length > 0 && !allowAdditionalPhotos) return;
      const files = Array.from(fileList).filter((f) =>
        f.type ? f.type.startsWith("image/") : true,
      );
      if (files.length === 0) return;

      const remaining = MAX_IMAGES - photos.length;
      if (remaining <= 0) {
        setLocalWarning(`单次最多保留 ${MAX_IMAGES} 张照片，请先移除已有照片。`);
        return;
      }

      const gen = ++captureGenRef.current;
      const initialAllowExif = allowExifRef.current;
      setLocalWarning(null);
      setIsProcessingFiles(true);

      const slice = files.slice(0, remaining);
      if (files.length > remaining) {
        setLocalWarning(
          `最多支持 ${MAX_IMAGES} 张照片，已自动选取前 ${remaining} 张。`,
        );
      }

      const prepared: PreparedPhoto[] = [];
      const errors: string[] = [];

      for (const file of slice) {
        if (unmountedRef.current || captureGenRef.current !== gen || isCaptureDisabledRef.current) {
          break;
        }
        try {
          const item = await compressImageFile(file, { readExif: initialAllowExif });
          prepared.push(item);
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : `处理图片 ${file.name} 失败`,
          );
        }
      }

      if (unmountedRef.current || captureGenRef.current !== gen || isCaptureDisabledRef.current) {
        if (!unmountedRef.current) {
          setIsProcessingFiles(false);
        }
        return;
      }

      if (prepared.length > 0) {
        const sanitized = allowExifRef.current
          ? prepared
          : prepared.map((item) => ({ ...item, exif: undefined }));
        onPhotosChange((prev) => [...prev, ...sanitized].slice(0, MAX_IMAGES));
      }
      if (errors.length > 0) {
        setLocalWarning(errors[0] ?? null);
      }
      setIsProcessingFiles(false);
    },
    [allowAdditionalPhotos, isCaptureDisabled, isProcessingFiles, onPhotosChange, photos.length],
  );

  const handleToggleAllowExif = async (checked: boolean) => {
    if (isCaptureDisabled || isProcessingFiles) return;
    allowExifRef.current = checked;
    onAllowExifChange(checked);
    if (!checked) {
      onPhotosChange((prev) =>
        prev.map((photo) => ({ ...photo, exif: undefined })),
      );
      return;
    }

    const targets = photos.filter(
      (p) => (p.hasExifTime || p.hasExifGps) && !p.exif && p.sourceFile,
    );
    if (targets.length === 0) return;

    const gen = captureGenRef.current;
    setIsReadingExif(true);
    try {
      const entries = await Promise.all(
        targets.map(async (p) => ({
          id: p.id,
          exif: p.sourceFile ? await extractImageExif(p.sourceFile) : undefined,
        })),
      );
      if (
        unmountedRef.current ||
        captureGenRef.current !== gen ||
        isCaptureDisabledRef.current ||
        !allowExifRef.current
      ) {
        return;
      }
      const exifById = new Map(entries.map((e) => [e.id, e.exif]));
      onPhotosChange((prev) =>
        prev.map((photo) =>
          exifById.has(photo.id)
            ? { ...photo, exif: exifById.get(photo.id) }
            : photo,
        ),
      );
    } finally {
      if (!unmountedRef.current) {
        setIsReadingExif(false);
      }
    }
  };

  // Desktop Ctrl+V paste image support
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      // Both responsive panels can be mounted; only the visible panel owns a paste.
      // A chat input may already have consumed the same native event.
      if (
        event.defaultPrevented ||
        isCaptureDisabled ||
        isProcessingFiles ||
        !panelRef.current?.getClientRects().length
      ) return;
      const items = event.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        event.preventDefault();
        void handleFiles(imageFiles);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [handleFiles, isCaptureDisabled, isProcessingFiles]);

  const hasAnyExifTime = photos.some((p) => p.hasExifTime);
  const hasAnyExifGps = photos.some((p) => p.hasExifGps);
  const hasDetectedExif = hasAnyExifTime || hasAnyExifGps;

  const exifConsentLabel =
    hasAnyExifTime && hasAnyExifGps
      ? "允许读取照片中的拍摄时间与位置信息"
      : hasAnyExifTime
        ? "允许读取照片中的拍摄时间信息"
        : "允许读取照片中的拍摄位置信息";

  const exifSummary = (() => {
    if (!allowExif) return null;
    const merged = mergePhotoExifContext(photos, "", true);
    if (!merged) return null;
    const parts: string[] = [];
    if (merged.capturedAt) {
      const d = new Date(merged.capturedAt);
      parts.push(
        Number.isNaN(d.getTime())
          ? merged.capturedAt
          : d.toLocaleDateString("zh-CN"),
      );
    }
    if (
      typeof merged.lat === "number" &&
      typeof merged.lng === "number"
    ) {
      parts.push(
        `${merged.lat.toFixed(2)}, ${merged.lng.toFixed(2)}`,
      );
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  })();

  return (
    <section
      ref={panelRef}
      className={`rounded-3xl border border-[#E8E6DF] bg-white ${
        compact ? "shrink-0 p-5" : "p-5 sm:p-6"
      }`}
    >
      {/* Studio Header */}
      <div
        className={`flex items-baseline justify-between gap-3 ${
          compact ? "mb-3" : "mb-4"
        }`}
      >
        <div>
          <h2 className="font-editorial text-lg font-semibold tracking-tight text-[#1B241E]">
            采集生物影像
          </h2>
          <p
            className={`mt-0.5 text-[#8C968E] ${
              compact ? "text-xs" : "text-[11px]"
            }`}
          >
            建议拍摄整体轮廓与关键部位特写，最多 {MAX_IMAGES} 张
          </p>
        </div>
        <span className="font-mono text-xs tracking-wider text-[#5B675E]">
          {photos.length}/{MAX_IMAGES}
        </span>
      </div>

      {/* Mock Mode scenario pill switcher */}
      {mockMode && (
        <div className={`rounded-2xl bg-[#F4F3EE] p-2 ${compact ? "mb-2" : "mb-4"}`}>
          <div className="mb-1 flex items-center justify-between px-1 text-[11px] text-[#5B675E]">
            <span>离线演示场景</span>
            <span className="font-mono text-[10px] text-[#8C968E]">MOCK</span>
          </div>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { key: "identified", label: "识别成功" },
                { key: "needs_more_info", label: "补拍追问" },
                { key: "danger", label: "剧毒预警" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                disabled={isCaptureDisabled}
                onClick={() => onMockScenarioChange(opt.key)}
                className={`rounded-xl px-2 text-xs font-medium transition ${
                  compact ? "min-h-[28px]" : "min-h-[32px]"
                } ${
                  mockScenario === opt.key
                    ? "bg-white text-[#1E4D36] shadow-2xs"
                    : "text-[#5B675E] hover:text-[#1B241E]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Hidden inputs for Camera (mobile) and Album/Desktop */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        disabled={isCaptureDisabled}
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={albumInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/*"
        multiple
        disabled={isCaptureDisabled}
        className="hidden"
        onChange={(e) => {
          if (e.target.files) void handleFiles(e.target.files);
          e.target.value = "";
        }}
      />

      {compact ? (
        /* Fixed-height desktop capture stage so 0->3 photos & EXIF consent never resize the box */
        <div className="flex h-[184px] flex-col">
          <div
            className="min-h-0 flex-1"
            onDragOver={(e) => {
              e.preventDefault();
              if (!isCaptureDisabled) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (!isCaptureDisabled && !isProcessingFiles && e.dataTransfer.files) {
                void handleFiles(e.dataTransfer.files);
              }
            }}
          >
            {photos.length === 0 ? (
              <div
                className={`relative flex h-full flex-col items-center justify-center rounded-2xl border border-dashed px-4 py-3 text-center transition ${
                  isDragging
                    ? "border-[#1E4D36] bg-[#EFF4F0]"
                    : "border-[#DAD6CC] bg-[#FAF9F6]"
                }`}
              >
                <span className="pointer-events-none absolute top-2.5 left-2.5 h-2.5 w-2.5 border-t border-l border-[#C5C0B4]" />
                <span className="pointer-events-none absolute top-2.5 right-2.5 h-2.5 w-2.5 border-t border-r border-[#C5C0B4]" />
                <span className="pointer-events-none absolute bottom-2.5 left-2.5 h-2.5 w-2.5 border-b border-l border-[#C5C0B4]" />
                <span className="pointer-events-none absolute right-2.5 bottom-2.5 h-2.5 w-2.5 border-r border-b border-[#C5C0B4]" />

                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#EFF4F0] text-[#1E4D36]">
                  <Camera className="h-4 w-4" strokeWidth={1.7} />
                </div>
                <p className="mt-2 text-xs font-medium text-[#1B241E]">
                  拍下或选取自然样本照片
                </p>
                <p className="mt-0.5 text-[11px] text-[#8C968E]">
                  支持植物、蘑菇真菌、昆虫与野生动物
                </p>

                <div className="mt-3 flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    disabled={isCaptureDisabled || isProcessingFiles}
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-[#1E4D36] px-4 text-xs font-medium text-white transition hover:bg-[#163B29] disabled:opacity-50"
                  >
                    <Camera className="h-3.5 w-3.5" strokeWidth={1.7} />
                    <span>拍照识别</span>
                  </button>
                  <button
                    type="button"
                    disabled={isCaptureDisabled || isProcessingFiles}
                    onClick={() => albumInputRef.current?.click()}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full border border-[#DDDAD0] bg-white px-4 text-xs font-medium text-[#1B241E] transition hover:bg-[#F4F3EE] disabled:opacity-50"
                  >
                    <ImagePlus
                      className="h-3.5 w-3.5 text-[#1E4D36]"
                      strokeWidth={1.7}
                    />
                    <span>从相册选图</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid h-full grid-cols-3 gap-2.5">
                {photos.map((photo, index) => (
                  <div
                    key={photo.id}
                    className="group relative h-full w-full overflow-hidden rounded-2xl border border-[#E8E6DF] bg-[#F4F3EE]"
                  >
                    <SafeImage
                      src={photo.previewUrl}
                      alt={`样本照片 ${index + 1}`}
                      className="h-full w-full object-cover"
                    />
                    <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-xs">
                      {index + 1}
                    </span>
                    {!isLocked && (
                      <button
                        type="button"
                        disabled={isCaptureDisabled}
                        onClick={() => {
                          setLocalWarning(null);
                          onPhotosChange((prev) =>
                            prev.filter((item) => item.id !== photo.id),
                          );
                        }}
                        aria-label={`移除照片 ${index + 1}`}
                        className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition hover:bg-[#B42318] disabled:opacity-40"
                      >
                        <X className="h-3 w-3" strokeWidth={2} />
                      </button>
                    )}
                  </div>
                ))}

                {showAddPhotoButton && (
                  <button
                    type="button"
                    disabled={isCaptureDisabled || isProcessingFiles}
                    onClick={() => albumInputRef.current?.click()}
                    className="flex h-full w-full flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-[#DAD6CC] bg-[#FAF9F6] text-[#5B675E] transition hover:border-[#1E4D36] hover:bg-[#EFF4F0]/60 hover:text-[#1E4D36] disabled:opacity-40"
                  >
                    <Plus className="h-4 w-4" strokeWidth={1.6} />
                    <span className="text-[11px] font-medium">添加角度</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Fixed single-line status / EXIF consent strip */}
          <div className="mt-2 flex h-[22px] shrink-0 items-center justify-between gap-2">
            {isProcessingFiles ? (
              <div className="flex items-center gap-1.5 text-[11px] text-[#1E4D36]">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>正在压缩影像并解析拍摄信息...</span>
              </div>
            ) : hasDetectedExif ? (
              <label className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 select-none">
                <span className="flex min-w-0 items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={allowExif}
                    disabled={isCaptureDisabled || isReadingExif || isProcessingFiles}
                    onChange={(e) =>
                      void handleToggleAllowExif(e.target.checked)
                    }
                    className="h-3.5 w-3.5 shrink-0 rounded border-[#C5C0B4] accent-[#1E4D36]"
                  />
                  <span className="truncate text-[11px] font-medium text-[#1B241E]">
                    {exifConsentLabel}
                  </span>
                </span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${
                    allowExif
                      ? "bg-[#EFF4F0] font-medium text-[#1E4D36]"
                      : "bg-[#F4F3EE] text-[#8C968E]"
                  }`}
                >
                  {isReadingExif
                    ? "读取中..."
                    : allowExif && exifSummary
                      ? exifSummary
                      : "默认不读取"}
                </span>
              </label>
            ) : (
              <p className="truncate text-[11px] text-[#8C968E]">
                支持植物、蘑菇、昆虫与野生动物 · 可直接拖入或 Ctrl+V 粘贴截图
              </p>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Viewfinder Canvas or Staged Thumbnails */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!isCaptureDisabled) setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (!isCaptureDisabled && !isProcessingFiles && e.dataTransfer.files) {
                void handleFiles(e.dataTransfer.files);
              }
            }}
          >
            {photos.length === 0 ? (
              <div
                className={`relative rounded-2xl border border-dashed px-4 py-7 text-center transition sm:py-8 ${
                  isDragging
                    ? "border-[#1E4D36] bg-[#EFF4F0]"
                    : "border-[#DAD6CC] bg-[#FAF9F6]"
                }`}
              >
                {/* Subtle viewfinder corner ticks */}
                <span className="pointer-events-none absolute top-3 left-3 h-3 w-3 border-t border-l border-[#C5C0B4]" />
                <span className="pointer-events-none absolute top-3 right-3 h-3 w-3 border-t border-r border-[#C5C0B4]" />
                <span className="pointer-events-none absolute bottom-3 left-3 h-3 w-3 border-b border-l border-[#C5C0B4]" />
                <span className="pointer-events-none absolute right-3 bottom-3 h-3 w-3 border-r border-b border-[#C5C0B4]" />

                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[#EFF4F0] text-[#1E4D36]">
                  <Camera className="h-5 w-5" strokeWidth={1.6} />
                </div>
                <p className="mt-3 text-sm font-medium text-[#1B241E]">
                  拍下或选取自然样本照片
                </p>
                <p className="mt-1 text-xs text-[#8C968E]">
                  支持植物、蘑菇真菌、昆虫与野生动物
                </p>

                <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
                  <button
                    type="button"
                    disabled={isCaptureDisabled || isProcessingFiles}
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-full bg-[#1E4D36] px-5 text-sm font-medium text-white transition hover:bg-[#163B29] disabled:opacity-50 sm:flex-initial"
                  >
                    <Camera className="h-4 w-4" strokeWidth={1.7} />
                    <span>拍照识别</span>
                  </button>
                  <button
                    type="button"
                    disabled={isCaptureDisabled || isProcessingFiles}
                    onClick={() => albumInputRef.current?.click()}
                    className="inline-flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-full border border-[#DDDAD0] bg-white px-5 text-sm font-medium text-[#1B241E] transition hover:bg-[#F4F3EE] disabled:opacity-50 sm:flex-initial"
                  >
                    <ImagePlus
                      className="h-4 w-4 text-[#1E4D36]"
                      strokeWidth={1.7}
                    />
                    <span>从相册选图</span>
                  </button>
                </div>

                <p className="mt-3.5 hidden text-[11px] text-[#8C968E] sm:block">
                  可将图片直接拖入取景框，或按 Ctrl+V 粘贴剪贴板截图
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-2.5">
                  {photos.map((photo, index) => (
                    <div
                      key={photo.id}
                      className="group relative aspect-square overflow-hidden rounded-2xl border border-[#E8E6DF] bg-[#F4F3EE]"
                    >
                      <SafeImage
                        src={photo.previewUrl}
                        alt={`样本照片 ${index + 1}`}
                        className="h-full w-full object-cover"
                      />
                      <span className="absolute bottom-1.5 left-1.5 rounded-full bg-black/55 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-xs">
                        {index + 1}
                      </span>
                      {!isLocked && (
                        <button
                          type="button"
                          disabled={isCaptureDisabled}
                          onClick={() => {
                            setLocalWarning(null);
                            onPhotosChange((prev) =>
                              prev.filter((item) => item.id !== photo.id),
                            );
                          }}
                          aria-label={`移除照片 ${index + 1}`}
                          className="absolute top-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition hover:bg-[#B42318] disabled:opacity-40"
                        >
                          <X className="h-3.5 w-3.5" strokeWidth={2} />
                        </button>
                      )}
                    </div>
                  ))}

                  {showAddPhotoButton && (
                    <button
                      type="button"
                      disabled={isCaptureDisabled || isProcessingFiles}
                      onClick={() => albumInputRef.current?.click()}
                      className="flex aspect-square flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-[#DAD6CC] bg-[#FAF9F6] text-[#5B675E] transition hover:border-[#1E4D36] hover:bg-[#EFF4F0]/60 hover:text-[#1E4D36] disabled:opacity-40"
                    >
                      <Plus className="h-5 w-5" strokeWidth={1.6} />
                      <span className="text-[11px] font-medium">添加角度</span>
                    </button>
                  )}
                </div>

                {showAddPhotoButton && (
                  <div className="flex items-center gap-2 sm:hidden">
                    <button
                      type="button"
                      disabled={isCaptureDisabled || isProcessingFiles}
                      onClick={() => cameraInputRef.current?.click()}
                      className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-full border border-[#E8E6DF] bg-[#FAF9F6] text-xs font-medium text-[#1B241E]"
                    >
                      <Camera className="h-3.5 w-3.5 text-[#1E4D36]" />
                      <span>继续拍照</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {isProcessingFiles && (
              <div className="mt-2.5 flex items-center justify-center gap-2 text-xs text-[#1E4D36]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>正在压缩影像并解析拍摄信息...</span>
              </div>
            )}
          </div>

          {/* EXIF Privacy Consent Checkbox (only shown when photo metadata detected) */}
          {hasDetectedExif && (
            <div className="mt-3 rounded-2xl border border-[#E8E6DF] bg-[#FAF9F6] px-3.5 py-3">
              <label className="flex cursor-pointer items-start gap-2.5 select-none">
                <input
                  type="checkbox"
                  checked={allowExif}
                  disabled={isCaptureDisabled || isReadingExif || isProcessingFiles}
                  onChange={(e) => void handleToggleAllowExif(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-[#C5C0B4] accent-[#1E4D36]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-[#1B241E]">
                    {exifConsentLabel}
                  </span>
                  {!allowExif ? (
                    <span className="mt-0.5 block text-[11px] text-[#8C968E]">
                      默认不读取、不上传照片中的时间与 GPS 隐私信息
                    </span>
                  ) : isReadingExif ? (
                    <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-[#1E4D36]">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>正在读取拍摄元数据...</span>
                    </span>
                  ) : (
                    exifSummary && (
                      <span className="mt-1 inline-flex items-center gap-1.5 rounded-full bg-[#EFF4F0] px-2.5 py-0.5 text-[11px] font-medium text-[#1E4D36]">
                        <MapPin className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                        <span>已授权读取：{exifSummary}</span>
                      </span>
                    )
                  )}
                </span>
              </label>
            </div>
          )}
        </>
      )}

      {/* Always-open Optional Location & Observation Note */}
      <div
        className={`border-t border-[#EFECE6] ${
          compact ? "mt-3 pt-3" : "mt-4 pt-3.5"
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[#5B675E]">
            补充观测地点或细节线索（可选）
          </span>
        </div>

        <div className={compact ? "mt-2 space-y-2" : "mt-2.5 space-y-2.5"}>
          <input
            type="text"
            maxLength={200}
            value={locationName}
            disabled={isCaptureDisabled}
            onChange={(e) => onLocationNameChange(e.target.value)}
            placeholder="观测地点，如：杭州植物园 / 阳台盆栽"
            className={`w-full rounded-xl border border-[#E2DFD7] bg-[#FAF9F6] text-sm text-[#1B241E] placeholder:text-[#8C968E] focus:border-[#1E4D36] focus:bg-white focus:outline-none ${
              compact ? "h-[38px] px-3" : "min-h-[42px] px-3.5"
            }`}
          />

          <textarea
            rows={2}
            maxLength={1000}
            disabled={isCaptureDisabled}
            value={userNote}
            onChange={(e) => onUserNoteChange(e.target.value)}
            placeholder="补充观察线索：尺寸大小、气味、生长基质或特殊斑纹..."
            className={`w-full resize-none rounded-xl border border-[#E2DFD7] bg-[#FAF9F6] text-[#1B241E] placeholder:text-[#8C968E] focus:border-[#1E4D36] focus:bg-white focus:outline-none ${
              compact
                ? "min-h-[60px] px-3 py-2 text-xs leading-relaxed"
                : "px-3.5 py-2.5 text-sm"
            }`}
          />
        </div>
      </div>

      {localWarning && !isLocked && (
        <div
          className={`rounded-xl border border-[#E8D5B5] bg-[#FFFAEB] text-xs leading-relaxed text-[#5C3A10] ${
            compact ? "mt-2.5 px-3 py-2 text-[11px]" : "mt-3 px-3.5 py-2.5"
          }`}
        >
          {localWarning}
        </div>
      )}

      {/* Primary Action */}
      <div className={`flex items-center gap-2.5 ${compact ? "mt-3" : "mt-4"}`}>
        <button
          type="button"
          disabled={
            photos.length === 0 ||
            isCaptureDisabled ||
            isProcessingFiles ||
            isReadingExif
          }
          onClick={() => {
            setLocalWarning(null);
            onSubmit();
          }}
          className={`flex flex-1 items-center justify-center gap-2 rounded-full bg-[#1E4D36] px-5 text-sm font-medium text-white transition hover:bg-[#163B29] disabled:cursor-not-allowed disabled:bg-[#1E4D36]/35 ${
            compact ? "h-[44px]" : "min-h-[50px]"
          }`}
        >
          {isIdentifying ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>深度辨识中...</span>
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" strokeWidth={1.7} />
              <span>
                {isLocked ? "辨识已完成" : previousAnalysis ? "提交补拍并复核" : "开始智能识别"}
              </span>
            </>
          )}
        </button>

        {!isLocked && (photos.length > 0 || userNote || previousAnalysis) && (
          <button
            type="button"
            disabled={isCaptureDisabled || isProcessingFiles || isReadingExif}
            onClick={() => {
              captureGenRef.current += 1;
              setLocalWarning(null);
              onResetAll();
            }}
            title="清空当前样本"
            className={`flex items-center justify-center rounded-full border border-[#E8E6DF] bg-white text-[#5B675E] transition hover:bg-[#F4F3EE] hover:text-[#1B241E] disabled:opacity-40 ${
              compact ? "h-[44px] w-[44px]" : "min-h-[50px] min-w-[50px]"
            }`}
          >
            <RotateCcw className="h-4 w-4" strokeWidth={1.7} />
          </button>
        )}
      </div>
    </section>
  );
}
