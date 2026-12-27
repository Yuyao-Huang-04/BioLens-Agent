"use client";

import {
  ArrowRight,
  Camera,
  CircleCheck,
  ImagePlus,
  Images,
  Loader2,
  MapPin,
  NotebookPen,
  Plus,
  RotateCcw,
  ScanLine,
  ScanSearch,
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
import { SpecimenLens, SpeciesList } from "./SpecimenLens";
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

  const emptyViewfinder = (
    <div className="viewfinder" data-dragging={isDragging}>
      {compact ? (
        <span className="capture-symbol">
          <Images size={24} strokeWidth={1.7} />
        </span>
      ) : <SpecimenLens />}
      <p className="text-[15px] font-semibold text-ink">
        {isDragging ? "松开以添加照片" : compact ? "拖入照片或点击下方按钮" : "拍下你遇见的生物"}
      </p>
      {compact ? (
        <p className="text-xs text-caption">支持 JPG、PNG、WebP · 可用 Ctrl + V 粘贴</p>
      ) : <SpeciesList />}
      <div className="viewfinder-actions">
        <button
          type="button"
          disabled={isCaptureDisabled || isProcessingFiles}
          onClick={() => cameraInputRef.current?.click()}
          className="control control-primary"
        >
          <Camera size={18} />
          拍照识别
        </button>
        <button
          type="button"
          disabled={isCaptureDisabled || isProcessingFiles}
          onClick={() => albumInputRef.current?.click()}
          className="control control-secondary"
        >
          <ImagePlus size={18} />
          从相册选图
        </button>
      </div>
      {!compact && (
        <p className="hidden text-xs text-caption sm:block">可拖入图片或使用 Ctrl + V 粘贴</p>
      )}
    </div>
  );

  return (
    <section
      ref={panelRef}
      data-locked={isLocked}
      className="capture-panel shrink-0 rounded-3xl border border-line bg-surface p-4 sm:p-5"
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2.5 text-[17px] font-semibold text-ink">
          <span className="section-icon"><ScanLine size={20} /></span>
          采集生物影像
        </h2>
        <span className="flex items-center gap-2 font-mono text-xs text-secondary">
          <span className="flex gap-1" aria-hidden="true">
            {Array.from({ length: MAX_IMAGES }, (_, i) => (
              <span key={i} className={`h-1.5 w-4 rounded-full ${i < photos.length ? "bg-pine" : "bg-edge"}`} />
            ))}
          </span>
          {photos.length}/{MAX_IMAGES}
        </span>
      </div>

      {/* Mock Mode scenario pill switcher */}
      {mockMode && (
        <div className={`rounded-2xl bg-muted p-2 ${compact ? "mb-2" : "mb-4"}`}>
          <div className="mb-1 flex items-center justify-between px-1 text-[11px] text-secondary">
            <span>离线演示场景</span>
            <span className="font-mono text-[10px] text-caption">MOCK</span>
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
                    ? "bg-surface text-pine shadow-2xs"
                    : "text-secondary hover:text-ink"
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
        <div className="capture-stage flex flex-col">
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
            {photos.length === 0 ? emptyViewfinder : (
              <div className="grid h-full auto-cols-fr grid-flow-col grid-rows-1 gap-2.5">
                {photos.map((photo, index) => (
                  <div
                    key={photo.id}
                    className="group relative h-full w-full overflow-hidden rounded-2xl border border-line bg-muted"
                  >
                    <SafeImage
                      src={photo.previewUrl}
                      alt={`样本照片 ${index + 1}`}
                      className="h-full w-full object-contain"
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
                        className="absolute top-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition hover:bg-danger-solid disabled:opacity-40"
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
                    className="add-photo flex h-full w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-frame bg-canvas text-secondary transition hover:border-pine hover:bg-mint/60 hover:text-pine disabled:opacity-40"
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
              <div className="flex items-center gap-1.5 text-[11px] text-pine">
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
                    className="h-3.5 w-3.5 shrink-0 rounded border-frame accent-pine"
                  />
                  <span className="truncate text-[11px] font-medium text-ink">
                    {exifConsentLabel}
                  </span>
                </span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] ${
                    allowExif
                      ? "bg-mint font-medium text-pine"
                      : "bg-muted text-caption"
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
              <p className="truncate text-[11px] text-caption">
                {isLocked ? "本次识别的样本照片" : `建议拍摄整体和关键部位特写，最多可添加 ${MAX_IMAGES} 张照片`}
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
            {photos.length === 0 ? emptyViewfinder : (
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-2.5">
                  {photos.map((photo, index) => (
                    <div
                      key={photo.id}
                      className="group relative aspect-square overflow-hidden rounded-2xl border border-line bg-muted"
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
                          className="absolute top-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-xs transition hover:bg-danger-solid disabled:opacity-40"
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
                      className="add-photo flex aspect-square flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-frame bg-canvas text-secondary transition hover:border-pine hover:bg-mint/60 hover:text-pine disabled:opacity-40"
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
                      className="control control-secondary min-h-11 flex-1 text-sm"
                    >
                      <Camera className="h-3.5 w-3.5 text-pine" />
                      <span>继续拍照</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {isProcessingFiles && (
              <div className="mt-2.5 flex items-center justify-center gap-2 text-xs text-pine">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>正在压缩影像并解析拍摄信息...</span>
              </div>
            )}
          </div>

          {/* EXIF Privacy Consent Checkbox (only shown when photo metadata detected) */}
          {hasDetectedExif && (
            <div className="mt-3 rounded-2xl border border-line bg-canvas px-3.5 py-3">
              <label className="flex cursor-pointer items-start gap-2.5 select-none">
                <input
                  type="checkbox"
                  checked={allowExif}
                  disabled={isCaptureDisabled || isReadingExif || isProcessingFiles}
                  onChange={(e) => void handleToggleAllowExif(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-frame accent-pine"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-ink">
                    {exifConsentLabel}
                  </span>
                  {!allowExif ? (
                    <span className="mt-0.5 block text-[11px] text-caption">
                      默认不读取、不上传照片中的时间与 GPS 隐私信息
                    </span>
                  ) : isReadingExif ? (
                    <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-pine">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>正在读取拍摄元数据...</span>
                    </span>
                  ) : (
                    exifSummary && (
                      <span className="mt-1 inline-flex items-center gap-1.5 rounded-full bg-mint px-2.5 py-0.5 text-[11px] font-medium text-pine">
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

      <div
        hidden={isLocked && !locationName && !userNote}
        className={`border-t border-rule ${
          compact ? "mt-3 pt-3" : "mt-4 pt-3.5"
        }`}
      >
        <div className="flex items-center gap-2 text-sm font-semibold text-ink">
          观察记录
          {!isLocked && <span className="text-xs font-normal text-caption">可选</span>}
        </div>

        <div className={compact ? "mt-2 space-y-2" : "mt-2.5 space-y-2.5"}>
          <label className="observation-field" hidden={isLocked && !locationName}>
            <MapPin size={16} />
            <input
              aria-label="观测地点"
              type="text"
              maxLength={200}
              value={locationName}
              disabled={isCaptureDisabled}
              onChange={(e) => onLocationNameChange(e.target.value)}
              placeholder="观测地点，如杭州植物园"
              className="h-10"
            />
          </label>
          <label className="observation-field" hidden={isLocked && !userNote}>
            <NotebookPen size={16} />
            <textarea
              aria-label="观察线索"
              rows={2}
              maxLength={1000}
              disabled={isCaptureDisabled}
              value={userNote}
              onChange={(e) => onUserNoteChange(e.target.value)}
              placeholder="描述大小、斑纹、生长环境等细节…"
              className="resize-none py-2.5"
            />
          </label>
        </div>
      </div>

      {localWarning && !isLocked && (
        <div
          className={`rounded-xl border border-caution-line bg-caution-soft text-xs leading-relaxed text-caution-ink ${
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
          aria-busy={isIdentifying}
          className="control control-primary identify-button min-w-0 flex-1"
        >
          {isIdentifying ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>深度辨识中…</span>
            </>
          ) : isLocked ? (
            <>
              <CircleCheck size={19} />
              <span>辨识已完成</span>
            </>
          ) : (
            <>
              <ScanSearch className="h-5 w-5" strokeWidth={1.7} />
              <span>{previousAnalysis ? "提交补拍并复核" : "开始智能识别"}</span>
              <ArrowRight size={18} className="identify-arrow" />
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
            aria-label="清空当前样本"
            className="control control-secondary reset-sample"
          >
            <RotateCcw size={18} strokeWidth={1.8} />
          </button>
        )}
      </div>
    </section>
  );
}
