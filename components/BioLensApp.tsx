"use client";

import {
  ArrowLeft,
  BookOpen,
  Camera,
  Leaf,
  MessageSquareText,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearFieldGuideStorageError,
  deleteFieldGuideEntry,
  exportFieldGuideMarkdown,
  getLastFieldGuideStorageError,
  listFieldGuideEntries,
  saveFieldGuideEntry,
  toggleFavoriteFieldGuideEntry,
  updateFieldGuideEntryChat,
} from "@/lib/field-guide-db";
import {
  createInitialLiveStreamState,
  type LiveAgentStreamState,
  reduceLiveStreamState,
} from "@/lib/harness/events";
import { consumeAgentSseStream } from "@/lib/harness/sse";
import {
  compactChatHistoryForStorage,
  mergePhotoExifContext,
  type PreparedPhoto,
} from "@/lib/image-utils";
import {
  clampThinkingLevel,
  extractRecordedModelMetadata,
  getSelectableModels,
  type HarnessThinkingLevel,
  type ModelOption,
} from "@/lib/model-spec";
import {
  ALLOWED_IMAGE_MIMES,
  type AgentIdentifyResponse,
  type ChatMessage,
  type FieldGuideEntry,
  type IdentifyContext,
  type IdentifyImageInput,
  MAX_IMAGES,
  type MockScenario,
  type PreviousAnalysis,
  type TokenUsage,
} from "@/lib/schema";
import { DesktopLeftAuxPanel } from "./DesktopLeftAuxPanel";
import { DesktopResultDialog } from "./DesktopResultDialog";
import { ExpertChatPanel } from "./ExpertChatPanel";
import { FieldGuideView } from "./FieldGuideView";
import { IdentifyResultView } from "./IdentifyResultView";
import { ModelSelector } from "./ModelSelector";
import { PhotoCapturePanel } from "./PhotoCapturePanel";
import { DEFAULT_MODEL_NAME } from "./ReasoningTraceView";
import { SafeImage } from "./SafeImage";

type DesktopTab = "identify" | "guide";
type MobileTab = "identify" | "chat" | "guide";

type HealthState = {
  model: string;
  thinkingLevel: HarnessThinkingLevel;
  models: ModelOption[];
  mockMode: boolean;
  apiKeyConfigured: boolean;
};

const SELECTED_MODEL_STORAGE_KEY = "biolens_selected_model_v1";
const SELECTED_THINKING_STORAGE_KEY = "biolens_selected_thinking_v1";

function readStoredPreference(key: string): string | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(key)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

function writeStoredPreference(key: string, value: string): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function parseHealthModels(raw: unknown): ModelOption[] {
  if (!Array.isArray(raw)) return getSelectableModels();
  const valid = raw.filter(
    (item): item is ModelOption =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ModelOption).id === "string" &&
      typeof (item as ModelOption).displayName === "string" &&
      typeof (item as ModelOption).contextWindow === "number" &&
      Array.isArray((item as ModelOption).supportedThinkingLevels) &&
      Boolean((item as ModelOption).pricing),
  );
  return valid.length > 0 ? valid : getSelectableModels();
}

type IdentifyPageState = {
  photos: PreparedPhoto[];
  allowExif: boolean;
  userNote: string;
  locationName: string;
  previousAnalysis: PreviousAnalysis | null;
  mockScenario: MockScenario;
  identifyError: string | null;
  result: AgentIdentifyResponse | null;
  activeContext: IdentifyContext | undefined;
  activeThumbnails: string[];
  activeSpecimenImages: IdentifyImageInput[];
  chatMessages: ChatMessage[];
  chatUsage: TokenUsage | null;
  activeSavedId: string | null;
  mobileEditingCapture: boolean;
};

export function getMobileTopAction(state: {
  isIdentifying: boolean;
  hasSavedReturnState: boolean;
  isCaptureLocked: boolean;
}): "cancel" | "return" | "new_session" | "edit_capture" {
  if (state.isIdentifying) return "cancel";
  if (state.hasSavedReturnState) return "return";
  if (state.isCaptureLocked) return "new_session";
  return "edit_capture";
}

function toSpecimenImageInput(
  photo: PreparedPhoto,
  allowExif: boolean,
): IdentifyImageInput {
  const exif = allowExif ? photo.exif : undefined;
  const hasCapturedAt = Boolean(exif?.capturedAt);
  const hasGps =
    typeof exif?.lat === "number" && typeof exif?.lng === "number";
  return {
    mimeType: photo.mimeType,
    data: photo.base64,
    ...(hasCapturedAt || hasGps
      ? {
          metadata: {
            ...(hasCapturedAt ? { capturedAt: exif?.capturedAt } : {}),
            ...(hasGps ? { lat: exif?.lat, lng: exif?.lng } : {}),
          },
        }
      : {}),
  };
}

function createEntryId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `guide_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function dataUrlToImageInput(dataUrl: string): IdentifyImageInput | null {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/i.exec(
    dataUrl.trim(),
  );
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  if (!(ALLOWED_IMAGE_MIMES as readonly string[]).includes(mimeType)) {
    return null;
  }
  return {
    mimeType: mimeType as IdentifyImageInput["mimeType"],
    data: match[2],
  };
}

export function BioLensApp() {
  const [desktopTab, setDesktopTab] = useState<DesktopTab>("identify");
  const [mobileTab, setMobileTab] = useState<MobileTab>("identify");
  const [mobileEditingCapture, setMobileEditingCapture] = useState(false);

  const [health, setHealth] = useState<HealthState>(() => {
    const initialModels = getSelectableModels();
    const initialDefault = initialModels[0];
    return {
      model: initialDefault?.id ?? DEFAULT_MODEL_NAME,
      thinkingLevel: initialDefault?.thinkingLevel ?? "MINIMAL",
      models: initialModels,
      mockMode: false,
      apiKeyConfigured: true,
    };
  });
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [selectedThinkingLevel, setSelectedThinkingLevel] =
    useState<HarnessThinkingLevel | null>(null);

  // Capture & analysis state
  const [photos, setPhotos] = useState<PreparedPhoto[]>([]);
  const [allowExif, setAllowExif] = useState(false);
  const [userNote, setUserNote] = useState("");
  const [locationName, setLocationName] = useState("");
  const [previousAnalysis, setPreviousAnalysis] =
    useState<PreviousAnalysis | null>(null);
  const [mockScenario, setMockScenario] = useState<MockScenario>("identified");

  const [isIdentifying, setIsIdentifying] = useState(false);
  const [liveIdentifyStream, setLiveIdentifyStream] =
    useState<LiveAgentStreamState | null>(null);
  const [identifyError, setIdentifyError] = useState<string | null>(null);
  const [result, setResult] = useState<AgentIdentifyResponse | null>(null);
  const [activeContext, setActiveContext] = useState<
    IdentifyContext | undefined
  >(undefined);
  const [activeThumbnails, setActiveThumbnails] = useState<string[]>([]);
  const [activeSpecimenImages, setActiveSpecimenImages] = useState<
    IdentifyImageInput[]
  >([]);

  // Chat & Field Guide state
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatUsage, setChatUsage] = useState<TokenUsage | null>(null);
  const [entries, setEntries] = useState<FieldGuideEntry[]>([]);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [sessionKey, setSessionKey] = useState(0);
  const sessionIdRef = useRef(0);
  const photosRef = useRef<PreparedPhoto[]>(photos);
  const identifyAbortRef = useRef<AbortController | null>(null);
  const isSavingGuideRef = useRef(false);
  const [savedEntryReturnState, setSavedEntryReturnState] = useState<IdentifyPageState | null>(null);
  const isCaptureLocked = Boolean(savedEntryReturnState || (result && result.status !== "needs_more_info"));

  useEffect(() => {
    photosRef.current = photos;
  }, [photos]);

  const syncStorageWarning = useCallback(() => {
    setStorageWarning(getLastFieldGuideStorageError());
  }, []);

  const advanceSession = useCallback(() => {
    const next = sessionIdRef.current + 1;
    sessionIdRef.current = next;
    setSessionKey(next);
  }, []);

  useEffect(() => {
    return () => {
      identifyAbortRef.current?.abort();
      identifyAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    fetch("/api/health")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const availableModels = parseHealthModels(
          data && typeof data === "object" ? data.models : undefined,
        );
        const serverDefaultId =
          data &&
          typeof data === "object" &&
          typeof data.model === "string" &&
          data.model.trim()
            ? data.model.trim()
            : (availableModels[0]?.id ?? DEFAULT_MODEL_NAME);
        const serverDefaultModel =
          availableModels.find(
            (m) => m.id.toLowerCase() === serverDefaultId.toLowerCase(),
          ) ?? availableModels[0];
        const serverThinking = clampThinkingLevel(
          data &&
            typeof data === "object" &&
            typeof data.thinkingLevel === "string"
            ? data.thinkingLevel
            : undefined,
          serverDefaultModel?.supportedThinkingLevels ?? ["MINIMAL", "LOW"],
          serverDefaultModel?.thinkingLevel ?? "MINIMAL",
        );

        if (data && typeof data === "object") {
          setHealth({
            model: serverDefaultId,
            thinkingLevel: serverThinking,
            models: availableModels,
            mockMode: Boolean(data.mockMode),
            apiKeyConfigured: Boolean(data.apiKeyConfigured),
          });
        }

        const storedModelId = readStoredPreference(SELECTED_MODEL_STORAGE_KEY);
        const matchedStoredModel = storedModelId
          ? availableModels.find(
              (m) => m.id.toLowerCase() === storedModelId.toLowerCase(),
            )
          : undefined;
        if (matchedStoredModel) {
          setSelectedModelId(matchedStoredModel.id);
        }

        const targetModel = matchedStoredModel ?? serverDefaultModel;
        const storedThinking = readStoredPreference(
          SELECTED_THINKING_STORAGE_KEY,
        );
        if (storedThinking && targetModel) {
          const clamped = clampThinkingLevel(
            storedThinking,
            targetModel.supportedThinkingLevels,
            targetModel.thinkingLevel,
          );
          setSelectedThinkingLevel(clamped);
        }
      })
      .catch(() => {
        const fallbackModels = getSelectableModels();
        const storedModelId = readStoredPreference(SELECTED_MODEL_STORAGE_KEY);
        const matched = storedModelId
          ? fallbackModels.find(
              (m) => m.id.toLowerCase() === storedModelId.toLowerCase(),
            )
          : undefined;
        if (matched) setSelectedModelId(matched.id);
        const target = matched ?? fallbackModels[0];
        const storedThinking = readStoredPreference(
          SELECTED_THINKING_STORAGE_KEY,
        );
        if (storedThinking && target) {
          setSelectedThinkingLevel(
            clampThinkingLevel(
              storedThinking,
              target.supportedThinkingLevels,
              target.thinkingLevel,
            ),
          );
        }
      });

    void listFieldGuideEntries().then(setEntries);
  }, []);

  const activeModelOption =
    health.models.find(
      (m) =>
        m.id.toLowerCase() === (selectedModelId ?? health.model).toLowerCase(),
    ) ?? health.models[0];
  const activeModelId = activeModelOption?.id ?? health.model;
  const activeContextWindow = activeModelOption?.contextWindow;
  const activeThinkingLevel = clampThinkingLevel(
    selectedThinkingLevel ?? health.thinkingLevel,
    activeModelOption?.supportedThinkingLevels ?? ["MINIMAL", "LOW"],
    activeModelOption?.thinkingLevel ?? health.thinkingLevel,
  );

  const handleSelectModel = useCallback(
    (nextModelId: string) => {
      if (isIdentifying) return;
      const matched = health.models.find(
        (m) => m.id.toLowerCase() === nextModelId.trim().toLowerCase(),
      );
      if (!matched) return;
      setSelectedModelId(matched.id);
      writeStoredPreference(SELECTED_MODEL_STORAGE_KEY, matched.id);
      const nextThinking = clampThinkingLevel(
        selectedThinkingLevel ?? health.thinkingLevel,
        matched.supportedThinkingLevels,
        matched.thinkingLevel,
      );
      setSelectedThinkingLevel(nextThinking);
      writeStoredPreference(SELECTED_THINKING_STORAGE_KEY, nextThinking);
    },
    [health.models, health.thinkingLevel, isIdentifying, selectedThinkingLevel],
  );

  const handleSelectThinkingLevel = useCallback(
    (nextLevel: HarnessThinkingLevel) => {
      if (isIdentifying || !activeModelOption) return;
      const clamped = clampThinkingLevel(
        nextLevel,
        activeModelOption.supportedThinkingLevels,
        activeModelOption.thinkingLevel,
      );
      setSelectedThinkingLevel(clamped);
      writeStoredPreference(SELECTED_THINKING_STORAGE_KEY, clamped);
    },
    [activeModelOption, isIdentifying],
  );

  const handlePhotosChange: React.Dispatch<
    React.SetStateAction<PreparedPhoto[]>
  > = useCallback((updater) => {
    if (isIdentifying || isCaptureLocked) return;
    const next =
      typeof updater === "function" ? updater(photosRef.current) : updater;
    photosRef.current = next;
    setPhotos(next);
    if (!next.some((p) => p.hasExifTime || p.hasExifGps)) {
      setAllowExif(false);
    }
  }, [isIdentifying, isCaptureLocked]);

  const handleCancelIdentify = useCallback(() => {
    if (!identifyAbortRef.current) return;
    identifyAbortRef.current.abort();
    identifyAbortRef.current = null;
    setIsIdentifying(false);
    setLiveIdentifyStream(null);
    setIdentifyError(null);
  }, []);

  const handleIdentify = useCallback(async () => {
    if (photos.length === 0 || isIdentifying || isCaptureLocked) return;

    const mergedContext = mergePhotoExifContext(
      photos,
      locationName,
      allowExif,
    );

    identifyAbortRef.current?.abort();
    const controller = new AbortController();
    identifyAbortRef.current = controller;

    const specimenImages = photos.map((p) =>
      toSpecimenImageInput(p, allowExif),
    );
    const nextThumbnails = photos.map((p) => p.thumbnailDataUrl);

    setIsIdentifying(true);
    setLiveIdentifyStream(createInitialLiveStreamState());
    setIdentifyError(null);
    setMobileEditingCapture(false);

    try {
      const response = await fetch("/api/identify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          images: specimenImages,
          userNote: userNote.trim() || undefined,
          context: mergedContext,
          previousAnalysis: previousAnalysis ?? undefined,
          mockScenario: health.mockMode ? mockScenario : undefined,
          model: activeModelId,
          thinkingLevel: activeThinkingLevel,
        }),
      });

      let data: AgentIdentifyResponse | { error?: string } | null = null;
      const contentType =
        response.headers?.get("content-type")?.toLowerCase() ?? "";

      if (response.ok && contentType.includes("text/event-stream")) {
        let streamError: string | null = null;
        await consumeAgentSseStream(response, {
          signal: controller.signal,
          onEvent: (event) => {
            if (controller.signal.aborted) return;
            setLiveIdentifyStream((prev) =>
              reduceLiveStreamState(
                prev ?? createInitialLiveStreamState(),
                event,
              ),
            );
            if (event.type === "final_result" && event.kind === "identify") {
              data = event.data;
            } else if (event.type === "error") {
              streamError = event.error;
            }
          },
        });
        if (streamError) {
          data = { error: streamError };
        }
      } else {
        try {
          data = (await response.json()) as
            | AgentIdentifyResponse
            | { error?: string };
        } catch {
          data = null;
        }
      }

      if (controller.signal.aborted) {
        return;
      }

      if (!response.ok || !data || !("status" in data)) {
        const fallbackMessage =
          response.status === 413
            ? "上传的照片总体积过大（HTTP 413），请减少照片数量或压缩后重试。"
            : `识别失败（HTTP ${response.status}），请稍后重试。`;
        throw new Error(
          (data && "error" in data && data.error) || fallbackMessage,
        );
      }

      if (data.degraded && !data.identification) {
        throw new Error(data.reply_markdown);
      }
      const enrichedResult: AgentIdentifyResponse = {
        ...data,
        model: data.model ?? activeModelId,
        thinking_level: data.thinking_level ?? activeThinkingLevel,
      };
      setActiveContext(mergedContext);
      setActiveThumbnails(nextThumbnails);
      setActiveSpecimenImages(specimenImages);
      setResult(enrichedResult);
      setChatMessages([]);
      setChatUsage(null);
      setActiveSavedId(null);
      advanceSession();
      if (data.status === "needs_more_info") {
        setPreviousAnalysis({
          common_name: data.identification?.common_name,
          scientific_name: data.identification?.scientific_name,
          category: data.identification?.category,
          confidence: data.identification?.confidence,
          summary: data.reply_markdown.slice(0, 600),
          clarification_questions: data.clarification_questions,
        });
      } else {
        setPreviousAnalysis(null);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      setIdentifyError(
        err instanceof Error ? err.message : "网络请求异常，请检查连接后重试。",
      );
    } finally {
      if (identifyAbortRef.current === controller) {
        identifyAbortRef.current = null;
        setIsIdentifying(false);
        setLiveIdentifyStream(null);
      }
    }
  }, [
    activeModelId,
    activeThinkingLevel,
    advanceSession,
    allowExif,
    health.mockMode,
    isIdentifying,
    isCaptureLocked,
    locationName,
    mockScenario,
    photos,
    previousAnalysis,
    userNote,
  ]);

  const handleSaveToGuide = async () => {
    if (!result || activeSavedId || isSavingGuideRef.current) return;

    isSavingGuideRef.current = true;
    const expectedSession = sessionIdRef.current;
    const now = new Date().toISOString();
    const id = createEntryId();
    const photoMetadata = activeSpecimenImages.map((img) => img.metadata);
    const hasAnyPhotoMetadata = photoMetadata.some(Boolean);
    try {
      const compactedChat = await compactChatHistoryForStorage(chatMessages);
      const newEntry: FieldGuideEntry = {
        id,
        createdAt: now,
        updatedAt: now,
        thumbnails:
          activeThumbnails.length > 0
            ? activeThumbnails
            : photos.map((p) => p.thumbnailDataUrl),
        ...(hasAnyPhotoMetadata ? { photoMetadata } : {}),
        userNote: userNote.trim() || undefined,
        context: activeContext,
        result,
        chatHistory: compactedChat,
        favorite: false,
      };
      const nextList = await saveFieldGuideEntry(newEntry);
      setEntries(nextList);
      syncStorageWarning();
      if (sessionIdRef.current === expectedSession) {
        setActiveSavedId(id);
      }
    } finally {
      isSavingGuideRef.current = false;
    }
  };

  const handleExportMarkdown = () => {
    if (!result) return;
    const tempEntry: FieldGuideEntry = {
      id: activeSavedId ?? "export",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      thumbnails: activeThumbnails,
      userNote: userNote.trim() || undefined,
      context: activeContext,
      result,
      chatHistory: chatMessages,
      favorite: false,
    };

    const markdown = exportFieldGuideMarkdown(tempEntry);
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const safeName = (
      result.identification?.common_name ?? "BioLens识别记录"
    ).replace(/[\\/:*?"<>|]/g, "_");
    link.href = url;
    link.download = `${safeName}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleStartFollowupCapture = () => {
    if (result?.status !== "needs_more_info") return;
    setPreviousAnalysis({
      common_name: result.identification?.common_name,
      scientific_name: result.identification?.scientific_name,
      category: result.identification?.category,
      confidence: result.identification?.confidence,
      summary: result.reply_markdown.slice(0, 600),
      clarification_questions: result.clarification_questions,
    });
    setDesktopTab("identify");
    setMobileTab("identify");
    setMobileEditingCapture(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleChatMessagesChange = useCallback(
    (
      expectedSessionKey: number,
      next: ChatMessage[],
      options?: { persist?: boolean },
    ) => {
      if (sessionIdRef.current !== expectedSessionKey) return;
      setChatMessages(next);
      // Only persist committed turns (never optimistic in-flight messages) so
      // tab/session switches cannot leave orphaned unanswered user turns in IndexedDB.
      if (activeSavedId && options?.persist !== false) {
        const targetId = activeSavedId;
        void compactChatHistoryForStorage(next)
          .then((compacted) => updateFieldGuideEntryChat(targetId, compacted))
          .then((updated) => {
            setEntries(updated);
            syncStorageWarning();
          });
      }
    },
    [activeSavedId, syncStorageWarning],
  );

  const handleChatUsageChange = useCallback(
    (expectedSessionKey: number, usage: TokenUsage) => {
      if (sessionIdRef.current !== expectedSessionKey) return;
      setChatUsage(usage);
    },
    [],
  );

  const handleOpenEntry = (entry: FieldGuideEntry) => {
    if (isIdentifying) return;
    setSavedEntryReturnState((previous) => previous ?? {
      photos, allowExif, userNote, locationName, previousAnalysis, mockScenario,
      identifyError, result, activeContext, activeThumbnails, activeSpecimenImages,
      chatMessages, chatUsage, activeSavedId, mobileEditingCapture,
    });
    const restoredPhotos = entry.thumbnails.slice(0, MAX_IMAGES).flatMap((dataUrl, index): PreparedPhoto[] => {
      const image = dataUrlToImageInput(dataUrl);
      if (!image) return [];
      return [{
        id: `${entry.id}_photo_${index + 1}`,
        fileName: `saved-photo-${index + 1}.${image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.split("/")[1]}`,
        mimeType: image.mimeType,
        base64: image.data,
        previewUrl: dataUrl,
        thumbnailDataUrl: dataUrl,
        sizeBytes: Math.floor(image.data.replace(/=+$/, "").length * 3 / 4),
        hasExifTime: false,
        hasExifGps: false,
      }];
    });
    setPhotos(restoredPhotos);
    setAllowExif(false);
    setUserNote(entry.userNote ?? "");
    setLocationName(entry.context?.locationName ?? "");
    setResult(entry.result);
    setActiveContext(entry.context);
    setActiveThumbnails(entry.thumbnails);
    setActiveSpecimenImages(
      restoredPhotos.map((photo, index) => {
        const meta = entry.photoMetadata?.[index];
        return {
          mimeType: photo.mimeType,
          data: photo.base64,
          ...(meta ? { metadata: meta } : {}),
        };
      }),
    );
    setChatMessages(entry.chatHistory ?? []);
    setChatUsage(null);
    setActiveSavedId(entry.id);
    advanceSession();
    setIdentifyError(null);
    setPreviousAnalysis(null);
    setMobileEditingCapture(false);
    setDesktopTab("identify");
    setMobileTab("identify");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleReturnFromEntry = () => {
    if (!savedEntryReturnState) return;
    const previous = savedEntryReturnState;
    setPhotos(previous.photos);
    setAllowExif(previous.allowExif);
    setUserNote(previous.userNote);
    setLocationName(previous.locationName);
    setPreviousAnalysis(previous.previousAnalysis);
    setMockScenario(previous.mockScenario);
    setIdentifyError(previous.identifyError);
    setResult(previous.result);
    setActiveContext(previous.activeContext);
    setActiveThumbnails(previous.activeThumbnails);
    setActiveSpecimenImages(previous.activeSpecimenImages);
    setChatMessages(previous.chatMessages);
    setChatUsage(previous.chatUsage);
    setActiveSavedId(previous.activeSavedId);
    setMobileEditingCapture(previous.mobileEditingCapture);
    setSavedEntryReturnState(null);
    advanceSession();
    setDesktopTab("identify");
    setMobileTab("identify");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleResetAll = () => {
    identifyAbortRef.current?.abort();
    identifyAbortRef.current = null;
    setIsIdentifying(false);
    setSavedEntryReturnState(null);
    setPhotos([]);
    setAllowExif(false);
    setUserNote("");
    setLocationName("");
    setPreviousAnalysis(null);
    setIdentifyError(null);
    setResult(null);
    setActiveContext(undefined);
    setActiveThumbnails([]);
    setActiveSpecimenImages([]);
    setChatMessages([]);
    setChatUsage(null);
    setActiveSavedId(null);
    setMobileEditingCapture(false);
    setDesktopTab("identify");
    setMobileTab("identify");
    advanceSession();
  };

  const activePreviewUrls =
    photos.length > 0 ? photos.map((p) => p.previewUrl) : activeThumbnails;
  const activePreviewUrl = activePreviewUrls[0];
  const showMobileMonograph =
    (!mobileEditingCapture || isCaptureLocked) &&
    (isIdentifying || Boolean(result) || Boolean(identifyError));
  const allowAdditionalPhotos =
    (!result && !identifyError) || result?.status === "needs_more_info";

  const canStartNewSession = Boolean(
    result || identifyError || chatMessages.length > 0,
  );

  const mobileTopAction = getMobileTopAction({
    isIdentifying,
    hasSavedReturnState: Boolean(savedEntryReturnState),
    isCaptureLocked,
  });

  // Preserve the historical model/thinking level recorded on the current or opened
  // Field Guide result instead of overwriting its display with the active selector.
  const resultModelMeta = result
    ? extractRecordedModelMetadata(result, DEFAULT_MODEL_NAME)
    : null;
  const displayResultModelId =
    isIdentifying || !resultModelMeta ? activeModelId : resultModelMeta.model;

  return (
    <div className="min-h-screen bg-[#FAF9F6] pb-24 lg:flex lg:h-screen lg:flex-col lg:overflow-hidden lg:pb-0">
      {/* Minimal Editorial Top Header */}
      <header className="pt-safe sticky top-0 z-30 shrink-0 border-b border-[#E8E6DF] bg-[#FAF9F6]/92 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#1E4D36] text-white">
              <Leaf className="h-4 w-4" strokeWidth={1.8} />
            </div>
            <div className="flex items-baseline gap-2">
              <span className="font-editorial text-lg font-semibold tracking-tight text-[#1B241E]">
                BioLens
              </span>
              <span className="hidden text-xs text-[#8C968E] sm:inline">
                自然博物识别智能体
              </span>
              {health.mockMode && (
                <span className="rounded-full bg-[#EFF4F0] px-2 py-0.5 font-mono text-[10px] font-medium text-[#1E4D36]">
                  MOCK
                </span>
              )}
            </div>
          </div>

          {/* Desktop Switcher */}
          <div className="hidden items-center gap-2.5 lg:flex">
            <ModelSelector
              models={health.models}
              selectedModelId={activeModelId}
              thinkingLevel={activeThinkingLevel}
              defaultModelId={health.model}
              disabled={isIdentifying}
              onSelectModel={handleSelectModel}
              onSelectThinkingLevel={handleSelectThinkingLevel}
            />
            <nav className="flex items-center gap-1 rounded-full border border-[#E8E6DF] bg-white p-1">
              <button
                type="button"
                onClick={() => setDesktopTab("identify")}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full px-4 text-xs font-medium transition ${
                  desktopTab === "identify"
                    ? "bg-[#1E4D36] text-white"
                    : "text-[#5B675E] hover:text-[#1B241E]"
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>生物识别</span>
              </button>
              <button
                type="button"
                onClick={() => setDesktopTab("guide")}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full px-4 text-xs font-medium transition ${
                  desktopTab === "guide"
                    ? "bg-[#1E4D36] text-white"
                    : "text-[#5B675E] hover:text-[#1B241E]"
                }`}
              >
                <BookOpen className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span>自然图鉴 ({entries.length})</span>
              </button>
            </nav>
          </div>

          {/* Mobile model switcher & subtle status */}
          <div className="flex items-center gap-2 lg:hidden">
            <ModelSelector
              compact
              models={health.models}
              selectedModelId={activeModelId}
              thinkingLevel={activeThinkingLevel}
              defaultModelId={health.model}
              disabled={isIdentifying}
              onSelectModel={handleSelectModel}
              onSelectThinkingLevel={handleSelectThinkingLevel}
            />
            <span className="hidden text-[11px] font-medium text-[#8C968E] sm:inline">
              图鉴 {entries.length}
            </span>
          </div>
        </div>
      </header>

      {/* Desktop Fixed-Viewport Two-Column Studio (lg and above) */}
      <main className="hidden lg:flex lg:min-h-0 lg:flex-1 lg:flex-col">
        <div
          className={
            desktopTab === "guide"
              ? "subtle-scroll flex-1 overflow-y-auto"
              : "hidden"
          }
        >
          <div className="mx-auto w-full max-w-6xl px-6 py-6">
            {storageWarning && (
              <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-[#F0DEC0] bg-[#FFFAEB] px-4 py-2.5 text-xs text-[#5C3A10]">
                <span>{storageWarning}</span>
                <button
                  type="button"
                  onClick={() => {
                    clearFieldGuideStorageError();
                    setStorageWarning(null);
                  }}
                  className="shrink-0 font-medium text-[#9A5B13] hover:underline"
                >
                  知道了
                </button>
              </div>
            )}
            <FieldGuideView
              entries={entries}
              onOpenEntry={handleOpenEntry}
              onToggleFavorite={(id) =>
                void toggleFavoriteFieldGuideEntry(id).then((next) => {
                  setEntries(next);
                  syncStorageWarning();
                })
              }
              onDeleteEntry={(id) =>
                void deleteFieldGuideEntry(id).then((next) => {
                  setEntries(next);
                  syncStorageWarning();
                  if (activeSavedId === id) setActiveSavedId(null);
                })
              }
            />
          </div>
        </div>

        <div
          className={
            desktopTab === "identify"
              ? "mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col px-6 py-4"
              : "hidden"
          }
        >
          {!health.mockMode && !health.apiKeyConfigured && (
            <div className="mb-3 shrink-0 rounded-2xl border border-[#F0DEC0] bg-[#FFFAEB] px-4 py-2.5 text-xs text-[#5C3A10]">
              服务端未检测到{" "}
              <code className="rounded bg-[#9A5B13]/10 px-1 py-0.5 font-mono">
                GEMINI_API_KEY
              </code>
              ，请配置环境变量或设置{" "}
              <code className="rounded bg-[#9A5B13]/10 px-1 py-0.5 font-mono">
                MOCK_MODE=true
              </code>
              。
            </div>
          )}

          {storageWarning && (
            <div className="mb-3 flex shrink-0 items-center justify-between gap-3 rounded-2xl border border-[#F0DEC0] bg-[#FFFAEB] px-4 py-2.5 text-xs text-[#5C3A10]">
              <span>{storageWarning}</span>
              <button
                type="button"
                onClick={() => {
                  clearFieldGuideStorageError();
                  setStorageWarning(null);
                }}
                className="shrink-0 font-medium text-[#9A5B13] hover:underline"
              >
                知道了
              </button>
            </div>
          )}

          <div className="grid min-h-0 flex-1 grid-cols-12 gap-5">
            {/* Left Column: Capture + Guide / Thinking Process within single viewport */}
            <div className="col-span-5 flex h-full min-h-0 flex-col gap-3 overflow-hidden">
              <PhotoCapturePanel
                key={sessionKey}
                compact
                photos={photos}
                onPhotosChange={handlePhotosChange}
                allowExif={allowExif}
                onAllowExifChange={setAllowExif}
                userNote={userNote}
                onUserNoteChange={setUserNote}
                locationName={locationName}
                onLocationNameChange={setLocationName}
                previousAnalysis={previousAnalysis}
                allowAdditionalPhotos={allowAdditionalPhotos}
                mockMode={health.mockMode}
                mockScenario={mockScenario}
                onMockScenarioChange={setMockScenario}
                isIdentifying={isIdentifying}
                isLocked={isCaptureLocked}
                onSubmit={() => void handleIdentify()}
                onResetAll={handleResetAll}
              />

              <DesktopLeftAuxPanel
                result={result}
                isIdentifying={isIdentifying}
                liveStream={liveIdentifyStream}
                modelName={displayResultModelId}
                recentEntries={entries}
                onOpenRecentEntry={handleOpenEntry}
              />
            </div>

            {/* Right Column: Fixed-height Scrollable Result + Continuous Chat Dialog */}
            <div className="col-span-7 h-full min-h-0">
              <DesktopResultDialog
                key={sessionKey}
                result={result}
                isIdentifying={isIdentifying}
                liveIdentifyStream={liveIdentifyStream}
                errorMessage={identifyError}
                userPreviewUrl={activePreviewUrl}
                userPreviewUrls={activePreviewUrls}
                isSaved={Boolean(activeSavedId)}
                modelName={activeModelId}
                thinkingLevel={activeThinkingLevel}
                contextWindow={activeContextWindow}
                reportModelName={resultModelMeta?.model}
                reportThinkingLevel={resultModelMeta?.thinkingLevel}
                context={activeContext}
                specimenImages={activeSpecimenImages}
                messages={chatMessages}
                onMessagesChange={(next, options) =>
                  handleChatMessagesChange(sessionKey, next, options)
                }
                latestChatUsage={chatUsage}
                onChatUsageChange={(usage) =>
                  handleChatUsageChange(sessionKey, usage)
                }
                onSaveToGuide={() => void handleSaveToGuide()}
                onExportMarkdown={handleExportMarkdown}
                onStartFollowupCapture={handleStartFollowupCapture}
                onRetryIdentify={() => void handleIdentify()}
                onCancelIdentify={handleCancelIdentify}
                onNewSession={handleResetAll}
                onReturn={savedEntryReturnState ? handleReturnFromEntry : undefined}
                canReset={canStartNewSession}
              />
            </div>
          </div>
        </div>
      </main>

      {/* Mobile Focused Flow (< lg) */}
      <main className="mx-auto max-w-2xl px-4 pt-5 lg:hidden">
        {!health.mockMode && !health.apiKeyConfigured && (
          <div className="mb-5 rounded-2xl border border-[#F0DEC0] bg-[#FFFAEB] px-4 py-3 text-xs text-[#5C3A10]">
            服务端未检测到{" "}
            <code className="rounded bg-[#9A5B13]/10 px-1 py-0.5 font-mono">
              GEMINI_API_KEY
            </code>
            ，请配置环境变量或设置{" "}
            <code className="rounded bg-[#9A5B13]/10 px-1 py-0.5 font-mono">
              MOCK_MODE=true
            </code>
            。
          </div>
        )}

        {storageWarning && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-[#F0DEC0] bg-[#FFFAEB] px-4 py-3 text-xs text-[#5C3A10]">
            <span>{storageWarning}</span>
            <button
              type="button"
              onClick={() => {
                clearFieldGuideStorageError();
                setStorageWarning(null);
              }}
              className="shrink-0 font-medium text-[#9A5B13] hover:underline"
            >
              知道了
            </button>
          </div>
        )}

        <div className="space-y-4">
          <div className={mobileTab === "identify" ? "" : "hidden"}>
            {showMobileMonograph ? (
                <div className="space-y-4">
                  {/* Compact top switch bar matching current capture lock state */}
                  <div className="flex items-center justify-between gap-3">
                    {mobileTopAction === "cancel" ? (
                      <button
                        type="button"
                        onClick={handleCancelIdentify}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-[#E8E6DF] bg-white px-3.5 text-xs font-medium text-[#5B675E] transition hover:border-[#B42318]/40 hover:bg-[#FEF3F2] hover:text-[#B42318]"
                      >
                        <X className="h-3.5 w-3.5" strokeWidth={1.8} />
                        <span>取消识别</span>
                      </button>
                    ) : mobileTopAction === "return" ? (
                      <button
                        type="button"
                        onClick={handleReturnFromEntry}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-[#E8E6DF] bg-white px-3.5 text-xs font-medium text-[#1B241E]"
                      >
                        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.7} />
                        <span>返回</span>
                      </button>
                    ) : mobileTopAction === "new_session" ? (
                      <button
                        type="button"
                        onClick={handleResetAll}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-[#E8E6DF] bg-white px-3.5 text-xs font-medium text-[#1B241E]"
                      >
                        <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.7} />
                        <span>新建识别</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setMobileEditingCapture(true)}
                        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-[#E8E6DF] bg-white px-3.5 text-xs font-medium text-[#1B241E]"
                      >
                        <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.7} />
                        <span>调整照片 / 重拍</span>
                      </button>
                    )}

                    {activePreviewUrl && (
                      <div className="flex items-center gap-2">
                        <div className="h-8 w-8 overflow-hidden rounded-full border border-[#E8E6DF] bg-white">
                          <SafeImage
                            src={activePreviewUrl}
                            alt="当前样本"
                            className="h-full w-full object-cover"
                          />
                        </div>
                        {!isIdentifying && !isCaptureLocked && (
                          <button
                            type="button"
                            onClick={handleResetAll}
                            className="text-xs font-medium text-[#5B675E] hover:text-[#1B241E]"
                          >
                            新样本
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <IdentifyResultView
                    result={result}
                    isIdentifying={isIdentifying}
                    liveStream={liveIdentifyStream}
                    errorMessage={identifyError}
                    userPreviewUrl={activePreviewUrl}
                    userPreviewUrls={activePreviewUrls}
                    isSaved={Boolean(activeSavedId)}
                    modelName={displayResultModelId}
                    onSaveToGuide={() => void handleSaveToGuide()}
                    onExportMarkdown={handleExportMarkdown}
                    onStartFollowupCapture={handleStartFollowupCapture}
                    onRetryIdentify={() => void handleIdentify()}
                  />
                </div>
              ) : (
                <div className="space-y-4">
                  {(result || identifyError) && (
                    <button
                      type="button"
                      onClick={() => setMobileEditingCapture(false)}
                      className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full bg-[#EFF4F0] px-3.5 text-xs font-medium text-[#1E4D36]"
                    >
                      <span>返回当前辨识报告</span>
                    </button>
                  )}

                  <PhotoCapturePanel
                    key={sessionKey}
                    photos={photos}
                    onPhotosChange={handlePhotosChange}
                    allowExif={allowExif}
                    onAllowExifChange={setAllowExif}
                    userNote={userNote}
                    onUserNoteChange={setUserNote}
                    locationName={locationName}
                    onLocationNameChange={setLocationName}
                    previousAnalysis={previousAnalysis}
                    allowAdditionalPhotos={allowAdditionalPhotos}
                    mockMode={health.mockMode}
                    mockScenario={mockScenario}
                    onMockScenarioChange={setMockScenario}
                    isIdentifying={isIdentifying}
                    isLocked={isCaptureLocked}
                    onSubmit={() => void handleIdentify()}
                    onResetAll={handleResetAll}
                  />
                </div>
              )}
          </div>

          <div className={mobileTab === "chat" ? "" : "hidden"}>
            <ExpertChatPanel
              key={sessionKey}
              result={result}
              isIdentifying={isIdentifying}
              modelName={activeModelId}
              thinkingLevel={activeThinkingLevel}
              contextWindow={activeContextWindow}
              context={activeContext}
              specimenImages={activeSpecimenImages}
              messages={chatMessages}
              onMessagesChange={(next, options) =>
                handleChatMessagesChange(sessionKey, next, options)
              }
              latestChatUsage={chatUsage}
              onChatUsageChange={(usage) =>
                handleChatUsageChange(sessionKey, usage)
              }
              onNewSession={handleResetAll}
              onReturn={savedEntryReturnState ? handleReturnFromEntry : undefined}
              canReset={canStartNewSession}
            />
          </div>

          {mobileTab === "guide" && (
            <FieldGuideView
              entries={entries}
              onOpenEntry={handleOpenEntry}
              onToggleFavorite={(id) =>
                void toggleFavoriteFieldGuideEntry(id).then((next) => {
                  setEntries(next);
                  syncStorageWarning();
                })
              }
              onDeleteEntry={(id) =>
                void deleteFieldGuideEntry(id).then((next) => {
                  setEntries(next);
                  syncStorageWarning();
                  if (activeSavedId === id) setActiveSavedId(null);
                })
              }
            />
          )}
        </div>
      </main>

      {/* Mobile Frosted Bottom Navigation */}
      <nav
        aria-label="移动端主导航"
        className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-[#E8E6DF] bg-white/92 px-3 pt-1.5 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-3 gap-1">
          <button
            type="button"
            onClick={() => setMobileTab("identify")}
            className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-2xl text-[11px] font-medium transition ${
              mobileTab === "identify"
                ? "bg-[#EFF4F0] text-[#1E4D36]"
                : "text-[#8C968E]"
            }`}
          >
            <Camera className="h-5 w-5" strokeWidth={1.7} />
            <span>识别</span>
          </button>

          <button
            type="button"
            onClick={() => setMobileTab("chat")}
            className={`relative flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-2xl text-[11px] font-medium transition ${
              mobileTab === "chat"
                ? "bg-[#EFF4F0] text-[#1E4D36]"
                : "text-[#8C968E]"
            }`}
          >
            <MessageSquareText className="h-5 w-5" strokeWidth={1.7} />
            <span>追问</span>
            {chatMessages.length > 0 && (
              <span className="absolute top-2 right-8 h-1.5 w-1.5 rounded-full bg-[#1E4D36]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setMobileTab("guide")}
            className={`flex min-h-[48px] flex-col items-center justify-center gap-0.5 rounded-2xl text-[11px] font-medium transition ${
              mobileTab === "guide"
                ? "bg-[#EFF4F0] text-[#1E4D36]"
                : "text-[#8C968E]"
            }`}
          >
            <BookOpen className="h-5 w-5" strokeWidth={1.7} />
            <span>图鉴 ({entries.length})</span>
          </button>
        </div>
      </nav>
    </div>
  );
}
