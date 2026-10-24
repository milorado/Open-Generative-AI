"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { processRecast, uploadFile, videoTool, generateImage, resumeRequest, cancelRequest } from "../muapi.js";
import { useLeaveGuard, newIdempotencyKey, savePendingRun, loadPendingRun, clearPendingRun } from "../runGuard.js";
import { costRange, addRanges, formatCostRange } from "../pricing.js";
import { useHandoff, sendToStudio } from "../handoff.js";
import { maxInputSeconds, aspectDiffers, formatSeconds, anchorPrompt, referenceSwapDuration, anchorAwaitsReview, redoAnchorPatch, ANCHOR_MODEL, ANCHOR_RESOLUTION } from "../videoParts.js";
import AnchorReview from "./AnchorReview.jsx";
import CompareSlider from "./CompareSlider.jsx";
import TrimPanel from "./TrimPanel.jsx";
import {
  recastModels,
  getRecastModelById,
  getAspectRatiosForRecastModel,
} from "../models.js";
import {
  PROMPT_CONTROL_LABEL_CLASS,
  PromptAspectRatioIcon,
  PromptAction,
  PromptChevronIcon,
  PromptComposer,
  PromptControls,
  PromptFooter,
  PromptMenuItem,
  PromptMenuList,
  PromptPopover,
  PromptPopoverHeader,
  PromptTextarea,
  promptControlClassName,
  promptMediaButtonClassName,
} from "./prompt/PromptComposer.jsx";
import StudioHeroCards from "./StudioHeroCards.jsx";

// ---------------------------------------------------------------------------
// Upload button states
// ---------------------------------------------------------------------------
const UPLOAD_STATE = {
  IDLE: "idle",
  UPLOADING: "uploading",
  READY: "ready",
};

function MediaPickerButton({
  accept,
  label,
  icon,
  onUpload,
  onClear,
  uploadState,
  progress,
  fileName,
  previewUrl,
  isVideo,
}) {
  const inputRef = useRef(null);

  const handleClick = (e) => {
    e.stopPropagation();
    if (uploadState === UPLOAD_STATE.READY) {
      onClear();
      return;
    }
    inputRef.current?.click();
  };

  const handleChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";
    await onUpload(file);
  };

  return (
    <button
      type="button"
      title={
        uploadState === UPLOAD_STATE.READY
          ? `${fileName} — click to clear`
          : `Upload ${label.toLowerCase()} file`
      }
      onClick={handleClick}
      className={promptMediaButtonClassName({
        active: uploadState === UPLOAD_STATE.READY,
      })}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={handleChange}
      />

      {/* Idle state */}
      {uploadState === UPLOAD_STATE.IDLE && (
        <div className="flex flex-col items-center justify-center gap-1 w-full h-full">
          {icon}
        </div>
      )}

      {/* Uploading indicator */}
      {uploadState === UPLOAD_STATE.UPLOADING && (
        <div className="flex flex-col items-center justify-center w-full h-full absolute inset-0 bg-black/80 z-20 backdrop-blur-[2px]">
          <svg className="w-8 h-8 -rotate-90">
            <circle
              cx="16"
              cy="16"
              r="14"
              stroke="currentColor"
              strokeWidth="2"
              fill="transparent"
              className="text-white/10"
            />
            <circle
              cx="16"
              cy="16"
              r="14"
              stroke="currentColor"
              strokeWidth="2"
              fill="transparent"
              strokeDasharray={88}
              strokeDashoffset={88 - (88 * progress) / 100}
              className="text-primary transition-all duration-300"
            />
          </svg>
          <span className="absolute text-[9px] font-black text-primary leading-none">
            {progress}%
          </span>
        </div>
      )}

      {/* Ready state */}
      {uploadState === UPLOAD_STATE.READY && (
        <div className="flex flex-col items-center justify-center gap-1 w-full h-full absolute inset-0 bg-primary/10 rounded-full group-hover:bg-primary/20 transition-all">
          {previewUrl ? (
            isVideo ? (
              <video
                src={previewUrl}
                className="w-full h-full object-cover"
                muted
              />
            ) : (
              <img
                src={previewUrl}
                alt=""
                className="w-full h-full object-cover"
              />
            )
          ) : (
            icon
          )}
        </div>
      )}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Assets history dropdown
// ---------------------------------------------------------------------------
function AssetsDropdown({
  videos,
  images,
  results,
  onSelectVideo,
  onSelectImage,
  onSelectResultAsVideo,
  onDeleteAsset,
  setFullscreenUrl,
  onClose,
  anchorRef,
}) {
  const [activeTab, setActiveTab] = useState("videos"); // 'videos' | 'images' | 'results'
  const dropRef = useRef(null);

  useEffect(() => {
    const handler = (e) => {
      if (
        !dropRef.current?.contains(e.target) &&
        !anchorRef?.current?.contains(e.target)
      ) {
        onClose();
      }
    };
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, [onClose, anchorRef]);

  const items = activeTab === "videos" ? videos : activeTab === "images" ? images : results;

  return (
    <PromptPopover
      ref={dropRef}
      className="w-80 max-h-80 overflow-hidden flex flex-col gap-2"
      onClick={(e) => e.stopPropagation()}
    >
      <PromptPopoverHeader className="mb-0">Asset Library</PromptPopoverHeader>
      {/* Tabs */}
      <div className="flex border-b border-white/5 pb-1">
        {["videos", "images", "results"].map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`flex-1 text-center py-1 text-xs font-bold capitalize transition-colors ${
              activeTab === tab
                ? "text-[#22d3ee] border-b border-[#22d3ee]"
                : "text-white/40 hover:text-white/80"
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Items list */}
      <div className="overflow-y-auto custom-scrollbar flex-1 flex flex-col gap-1.5 min-h-[180px] max-h-60">
        {items.length === 0 ? (
          <div className="flex flex-col items-center justify-center flex-1 py-10 text-xs text-white/20">
            No assets found
          </div>
        ) : (
          items.map((item, idx) => (
            <div
              key={idx}
              onClick={() => {
                if (activeTab === "videos") {
                  onSelectVideo(item.url, item.name);
                } else if (activeTab === "images") {
                  onSelectImage(item.url, item.name);
                } else {
                  onSelectResultAsVideo(item.url, item.name);
                }
              }}
              className="flex items-center justify-between p-2 rounded-xl bg-white/[0.02] border border-white/[0.04] hover:bg-white/5 hover:border-white/10 transition-all gap-2 group/item cursor-pointer"
            >
              {/* Media Preview Thumbnail */}
              <div className="w-10 h-10 rounded-lg overflow-hidden bg-white/5 flex-shrink-0 relative">
                {activeTab === "images" ? (
                  <img
                    src={item.url}
                    alt=""
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <video
                    src={item.url}
                    className="w-full h-full object-cover"
                    muted
                    playsInline
                    loop
                  />
                )}
                {/* Enlarge preview overlay */}
                <button
                  type="button"
                  title="Enlarge preview"
                  onClick={(e) => {
                    e.stopPropagation();
                    setFullscreenUrl(item.url);
                  }}
                  className="absolute inset-0 bg-black/60 opacity-0 group-hover/item:opacity-100 flex items-center justify-center transition-opacity text-white hover:text-[#22d3ee]"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                    <line x1="11" y1="8" x2="11" y2="14" />
                    <line x1="8" y1="11" x2="14" y2="11" />
                  </svg>
                </button>
              </div>

              {/* Info */}
              <div className="flex-1 min-w-0 flex flex-col">
                <span className="text-xs text-white/95 font-semibold truncate" title={item.name}>
                  {item.name}
                </span>
                <span className="text-[9px] text-white/30 truncate mt-0.5">
                  {new Date(item.timestamp || Date.now()).toLocaleDateString()}
                </span>
              </div>

              {/* Actions */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="text-xs text-black font-black px-2.5 py-1 bg-[#22d3ee] rounded-md hover:bg-[#22d3ee]/90 transition-colors"
                >
                  Use
                </button>
                <button
                  type="button"
                  title="Delete from Library"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteAsset(activeTab, item.url);
                  }}
                  className="p-1.5 text-white/30 hover:text-red-500 rounded hover:bg-white/5 transition-colors"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <polyline points="3 6 5 6 21 6" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </PromptPopover>
  );
}

// ---------------------------------------------------------------------------
// Inline dropdown
// ---------------------------------------------------------------------------
function Dropdown({
  isOpen,
  title,
  items,
  selectedId,
  onSelect,
  onClose,
  anchorRef,
  className = "",
}) {
  const dropRef = useRef(null);

  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (
        !dropRef.current?.contains(e.target) &&
        !anchorRef?.current?.contains(e.target)
      ) {
        onClose();
      }
    };
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, [isOpen, onClose, anchorRef]);

  if (!isOpen) return null;

  return (
    <PromptPopover
      ref={dropRef}
      className={className}
      onClick={(e) => e.stopPropagation()}
    >
      <PromptPopoverHeader>{title}</PromptPopoverHeader>
      <PromptMenuList>
      {items.map((item) => (
        <PromptMenuItem
          key={item.id}
          selected={item.id === selectedId}
          description={item.description?.slice(0, 75)}
          onClick={() => {
            onSelect(item);
            onClose();
          }}
        >
          {item.name}
        </PromptMenuItem>
      ))}
      </PromptMenuList>
    </PromptPopover>
  );
}

// ---------------------------------------------------------------------------
// SVG icons
// ---------------------------------------------------------------------------
const VideoIcon = ({
  className = "text-white/40 group-hover:text-primary transition-colors",
}) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    className={className}
  >
    <polygon points="23 7 16 12 23 17 23 7" />
    <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
  </svg>
);

const ImageIcon = ({
  className = "text-white/40 group-hover:text-primary transition-colors",
}) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    className={className}
  >
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </svg>
);

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------
const RUN_KEY = "hg_recast_pending_run_v1";

export default function RecastStudio({
  apiKey,
  onGenerationComplete,
  onGenerationError,
  historyItems,
  droppedFiles,
  onFilesHandled,
}) {
  const PERSIST_KEY = "hg_recast_studio_persistent";

  // ── Model state ───────────────────────────────────────────────────────────
  const firstModel = recastModels[0];
  const [selectedModelId, setSelectedModelId] = useState(firstModel?.id ?? "");
  const [selectedAspectRatio, setSelectedAspectRatio] = useState(
    firstModel?.inputs?.aspect_ratio?.default ?? "16:9",
  );

  // ── Upload state ──────────────────────────────────────────────────────────
  const [videoState, setVideoState] = useState(UPLOAD_STATE.IDLE);
  const [videoName, setVideoName] = useState("");
  const [videoUrl, setVideoUrl] = useState(null);
  const [videoProgress, setVideoProgress] = useState(0);

  const [imageState, setImageState] = useState(UPLOAD_STATE.IDLE);
  const [imageName, setImageName] = useState("");
  const [imageUrl, setImageUrl] = useState(null);
  const [imageProgress, setImageProgress] = useState(0);

  // ── Prompt ────────────────────────────────────────────────────────────────
  const [prompt, setPrompt] = useState("");

  // ── Character Orientation ─────────────────────────────────────────────────
  const [characterOrientation, setCharacterOrientation] = useState("image");

  // ── First-frame anchor, source info, trim, compare ────────────────────────
  // Anchor: put the character into the source's first frame with an image
  // edit, then swap from that frame (locks face and outfit early).
  const [anchorOn, setAnchorOn] = useState(true);
  // Preview: stop once the anchor exists; the paid swap waits for Approve.
  const [previewAnchor, setPreviewAnchor] = useState(true);
  const [review, setReview] = useState(null); // the paused run
  const [stage, setStage] = useState("");
  const [videoMeta, setVideoMeta] = useState(null); // { duration, width, height }
  const [showTrim, setShowTrim] = useState(false);
  const [compare, setCompare] = useState(null); // { before, after }
  const [fittingId, setFittingId] = useState(null);
  // A swap chain cut short by a reload (saved after each step; see runGuard.js).
  const [interrupted, setInterrupted] = useState(null);
  const [swapRequestId, setSwapRequestId] = useState(null);
  const [cancelNote, setCancelNote] = useState(null);

  // ── Assets Library ────────────────────────────────────────────────────────
  const [assetVideos, setAssetVideos] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("hg_recast_studio_assets");
        if (stored) {
          const data = JSON.parse(stored);
          return data.videos || [];
        }
      } catch (err) {}
    }
    return [];
  });

  const [assetImages, setAssetImages] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("hg_recast_studio_assets");
        if (stored) {
          const data = JSON.parse(stored);
          return data.images || [];
        }
      } catch (err) {}
    }
    return [];
  });

  const [assetResults, setAssetResults] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("hg_recast_studio_assets");
        if (stored) {
          const data = JSON.parse(stored);
          return data.results || [];
        }
      } catch (err) {}
    }
    return [];
  });

  // ── Generation / UI state ─────────────────────────────────────────────────
  const [isGenerating, setIsGenerating] = useState(false);
  const [generateError, setGenerateError] = useState(null);
  const [fullscreenUrl, setFullscreenUrl] = useState(null);

  // ── History ───────────────────────────────────────────────────────────────
  const [internalHistory, setInternalHistory] = useState([]);
  const history = historyItems ?? internalHistory;

  // ── Dropdown state ────────────────────────────────────────────────────────
  const [openDropdown, setOpenDropdown] = useState(null); // 'model' | 'aspect' | 'orientation' | 'assets' | null
  const modelBtnRef = useRef(null);
  const aspectBtnRef = useRef(null);
  const orientationBtnRef = useRef(null);
  const assetsBtnRef = useRef(null);
  const textareaRef = useRef(null);
  const hasRestored = useRef(false);

  // ── Persistence: Load ──────────────────────────────────────────────────────
  useEffect(() => {
    try {
      const stored = localStorage.getItem(PERSIST_KEY);
      if (stored) {
        const data = JSON.parse(stored);
        if (data.selectedModelId) setSelectedModelId(data.selectedModelId);
        if (data.selectedAspectRatio) setSelectedAspectRatio(data.selectedAspectRatio);
        if (data.characterOrientation) setCharacterOrientation(data.characterOrientation);
        if (typeof data.anchorOn === "boolean") setAnchorOn(data.anchorOn);
        if (typeof data.previewAnchor === "boolean") setPreviewAnchor(data.previewAnchor);
        if (data.videoUrl) {
          setVideoUrl(data.videoUrl);
          setVideoState(UPLOAD_STATE.READY);
        }
        if (data.imageUrl) {
          setImageUrl(data.imageUrl);
          setImageState(UPLOAD_STATE.READY);
        }
        if (data.videoName) setVideoName(data.videoName);
        if (data.imageName) setImageName(data.imageName);
        if (data.prompt) setPrompt(data.prompt);
        if (data.internalHistory) setInternalHistory(data.internalHistory);
      }
    } catch (err) {
      console.warn("Failed to load RecastStudio persistence:", err);
    } finally {
      hasRestored.current = true;
    }
  }, []);

  // ── Save Assets ────────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      localStorage.setItem(
        "hg_recast_studio_assets",
        JSON.stringify({
          videos: assetVideos,
          images: assetImages,
          results: assetResults,
        })
      );
    } catch (err) {
      console.warn("Failed to save RecastStudio assets:", err);
    }
  }, [assetVideos, assetImages, assetResults]);

  const handleDeleteAsset = (tab, url) => {
    if (tab === "videos") {
      setAssetVideos((prev) => prev.filter((item) => item.url !== url));
    } else if (tab === "images") {
      setAssetImages((prev) => prev.filter((item) => item.url !== url));
    } else {
      setAssetResults((prev) => prev.filter((item) => item.url !== url));
    }
  };

  // ── Persistence: Save ──────────────────────────────────────────────────────
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(
          PERSIST_KEY,
          JSON.stringify({
            selectedModelId,
            selectedAspectRatio,
            characterOrientation,
            anchorOn,
            previewAnchor,
            videoUrl,
            videoName,
            imageUrl,
            imageName,
            prompt,
            internalHistory,
          }),
        );
      } catch (err) {
        console.warn("Failed to save RecastStudio persistence:", err);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [
    selectedModelId,
    selectedAspectRatio,
    characterOrientation,
    anchorOn,
    previewAnchor,
    videoUrl,
    videoName,
    imageUrl,
    imageName,
    prompt,
    internalHistory,
  ]);

  // ── Derived model info ──────────────────────────────────────────────────────
  const selectedModel = getRecastModelById(selectedModelId);
  const aspectOptions = getAspectRatiosForRecastModel(selectedModelId);
  const showAspect = aspectOptions.length > 0;
  const showPrompt = !!selectedModel?.hasPrompt;
  // Kling motion control takes character_orientation (image: ≤10 s, video: ≤30 s).
  const takesOrientation = (selectedModel?.fal?.fields || []).includes("character_orientation");
  const maxSeconds = maxInputSeconds(selectedModel?.endpoint, { characterOrientation: takesOrientation ? characterOrientation : undefined });
  const tooLong = Boolean(videoMeta?.duration && maxSeconds && videoMeta.duration > maxSeconds + 0.05);

  // Price shown on the button: the swap (on the measured length) plus the anchor.
  const swapCost = formatCostRange(addRanges(
    costRange(
      selectedModel?.endpoint,
      selectedModel?.referenceSwap
        ? { duration: referenceSwapDuration(videoMeta?.duration) }
        : takesOrientation ? { character_orientation: characterOrientation } : {},
      { mediaSeconds: videoMeta?.duration },
    ),
    anchorOn ? costRange(ANCHOR_MODEL, { resolution: ANCHOR_RESOLUTION, images_list: ["frame", "character"] }) : null,
  ));

  useLeaveGuard(isGenerating);

  // A run interrupted by a reload: resume it if the swap was already sent
  // (nothing new to pay), otherwise offer to.
  const checkedPendingRun = useRef(false);
  useEffect(() => {
    if (checkedPendingRun.current) return; // once, even under StrictMode's double effects
    checkedPendingRun.current = true;
    const run = loadPendingRun(RUN_KEY);
    if (!run?.inputs) return;
    if (run.swapRequestId) executeRun(run);
    else if (anchorAwaitsReview(run)) setReview(run);
    else setInterrupted(run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Length and size of the source video (free server-side probe).
  useEffect(() => {
    setVideoMeta(null);
    setShowTrim(false);
    if (!videoUrl || !/^https:\/\//.test(videoUrl)) return undefined;
    let live = true;
    videoTool("probe", { url: videoUrl })
      .then((meta) => live && setVideoMeta(meta))
      .catch(() => {});
    return () => { live = false; };
  }, [videoUrl]);

  // Media sent from another studio ("Swap a character into this").
  useHandoff("body-swap", (payload) => {
    if (payload.videoUrl) {
      setVideoUrl(payload.videoUrl);
      setVideoName(payload.videoName || "From another studio");
      setVideoState(UPLOAD_STATE.READY);
    }
    if (payload.imageUrl) {
      setImageUrl(payload.imageUrl);
      setImageName(payload.imageName || "From another studio");
      setImageState(UPLOAD_STATE.READY);
    }
  });

  // ── Upload handlers ─────────────────────────────────────────────────────────
  const handleVideoPick = useCallback(
    async (file) => {
      if (file.size > 50 * 1024 * 1024) {
        alert("Video exceeds 50MB limit.");
        return;
      }
      setVideoState(UPLOAD_STATE.UPLOADING);
      setVideoProgress(0);
      try {
        const url = await uploadFile(apiKey, file, (pct) => setVideoProgress(pct));
        setVideoUrl(url);
        setVideoName(file.name);
        setVideoState(UPLOAD_STATE.READY);

        // Add to assets
        setAssetVideos((prev) => {
          const exists = prev.some((item) => item.url === url);
          if (exists) return prev;
          return [{ url, name: file.name, timestamp: new Date().toISOString() }, ...prev].slice(0, 30);
        });
      } catch (err) {
        setVideoState(UPLOAD_STATE.IDLE);
        alert(`Video upload failed: ${err.message}`);
      } finally {
        setVideoProgress(0);
      }
    },
    [apiKey],
  );

  const handlePromptInput = (e) => {
    setPrompt(e.target.value);
  };

  const handleImageUpload = useCallback(
    async (file) => {
      if (file.size > 10 * 1024 * 1024) {
        alert("Image exceeds 10MB limit.");
        return;
      }
      setImageState(UPLOAD_STATE.UPLOADING);
      setImageProgress(0);
      try {
        const url = await uploadFile(apiKey, file, (pct) => setImageProgress(pct));
        setImageUrl(url);
        setImageName(file.name);
        setImageState(UPLOAD_STATE.READY);

        // Add to assets
        setAssetImages((prev) => {
          const exists = prev.some((item) => item.url === url);
          if (exists) return prev;
          return [{ url, name: file.name, timestamp: new Date().toISOString() }, ...prev].slice(0, 30);
        });
      } catch (err) {
        setImageState(UPLOAD_STATE.IDLE);
        alert(`Image upload failed: ${err.message}`);
      } finally {
        setImageProgress(0);
      }
    },
    [apiKey],
  );

  // ── Handle Dropped Files ────────────────────────────────────────────────────
  useEffect(() => {
    if (droppedFiles && droppedFiles.length > 0) {
      const imageFiles = droppedFiles.filter((f) => f.type.startsWith("image/"));
      const videoFiles = droppedFiles.filter((f) => f.type.startsWith("video/"));
      if (videoFiles.length > 0) handleVideoPick(videoFiles[0]);
      if (imageFiles.length > 0) handleImageUpload(imageFiles[0]);
      onFilesHandled?.();
    }
  }, [droppedFiles, onFilesHandled, handleVideoPick, handleImageUpload]);

  // ── Model selection ─────────────────────────────────────────────────────────
  const handleModelSelect = (model) => {
    setSelectedModelId(model.id);
    const ratios = getAspectRatiosForRecastModel(model.id);
    if (ratios.length > 0) {
      setSelectedAspectRatio(model.inputs?.aspect_ratio?.default ?? ratios[0]);
    }
  };

  // ── History helpers ─────────────────────────────────────────────────────────
  const addToInternalHistory = useCallback((entry) => {
    setInternalHistory((prev) => [entry, ...prev].slice(0, 30));
  }, []);

  const downloadFile = async (url, filename) => {
    try {
      const response = await fetch(url);
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
    } catch {
      window.open(url, "_blank");
    }
  };

  // ── Generation ──────────────────────────────────────────────────────────────
  const handleGenerate = async () => {
    if (!videoUrl) {
      alert("Please upload a source video first.");
      return;
    }
    if (!imageUrl) {
      alert("Please upload a character image first.");
      return;
    }
    if (tooLong) {
      setShowTrim(true);
      return;
    }

    clearPendingRun(RUN_KEY);
    executeRun(savePendingRun(RUN_KEY, {
      startedAt: Date.now(),
      inputs: {
        videoUrl,
        imageUrl,
        prompt,
        modelId: selectedModelId,
        aspectRatio: showAspect ? selectedAspectRatio : null,
        characterOrientation: takesOrientation ? characterOrientation : null,
        anchorOn,
        previewAnchor: anchorOn && previewAnchor,
        sourceMeta: videoMeta ? { width: videoMeta.width, height: videoMeta.height, hasAudio: videoMeta.hasAudio } : null,
        sourceSeconds: videoMeta?.duration ?? null,
      },
      anchorKey: newIdempotencyKey(),
      swapKey: newIdempotencyKey(),
    }) || { inputs: { videoUrl, imageUrl, prompt, modelId: selectedModelId, anchorOn } });
  };

  // Runs (or resumes) one swap chain: frame → anchor → swap → probe. Progress
  // is saved after each step, and each paid submit reuses its idempotency key,
  // so a resumed run never pays for a step twice.
  const executeRun = async (initial) => {
    let run = initial;
    const save = (patch) => { run = savePendingRun(RUN_KEY, patch) || { ...run, ...patch }; };
    const { inputs } = run;
    const model = getRecastModelById(inputs.modelId);
    setInterrupted(null);
    setReview(null);
    setIsGenerating(true);
    setGenerateError(null);
    setCancelNote(null);
    let paused = false;

    try {
      // 1. First-frame anchor (optional). Any failure falls back to the plain image.
      let anchorUrl = run.anchorUrl || null;
      if (inputs.anchorOn && !anchorUrl && !run.anchorSkipped) {
        try {
          setStage("Placing your character in it…");
          let anchor;
          if (run.anchorRequestId) {
            anchor = await resumeRequest(run.anchorRequestId, 150);
          } else {
            if (!run.frameUrl) {
              setStage("Grabbing the first frame…");
              save({ frameUrl: (await videoTool("frame", { url: inputs.videoUrl, at: 0 })).url });
              setStage("Placing your character in it…");
            }
            anchor = await generateImage(apiKey, {
              model: ANCHOR_MODEL,
              prompt: anchorPrompt(inputs.prompt),
              images_list: [run.frameUrl, inputs.imageUrl],
              aspect_ratio: "auto",
              resolution: ANCHOR_RESOLUTION,
              idempotencyKey: run.anchorKey,
              onRequestId: (id) => save({ anchorRequestId: id }),
            });
          }
          if (anchor?.url) {
            anchorUrl = anchor.url;
            save({ anchorUrl });
          }
        } catch (anchorError) {
          console.warn("[RecastStudio] anchor skipped:", anchorError);
          save({ anchorSkipped: true });
        }
      }

      // Preview on: stop here until the anchor is approved (or redone).
      if (anchorAwaitsReview({ ...run, anchorUrl })) {
        paused = true;
        setReview({ ...run, anchorUrl });
        return;
      }

      // 2. The swap itself.
      setStage("Swapping…");
      let res;
      if (run.swapRequestId) {
        setSwapRequestId(run.swapRequestId);
        res = await resumeRequest(run.swapRequestId);
      } else {
        const params = {
          model: inputs.modelId,
          video_url: inputs.videoUrl,
          image_url: anchorUrl || inputs.imageUrl,
          idempotencyKey: run.swapKey,
          onRequestId: (id) => { save({ swapRequestId: id }); setSwapRequestId(id); },
        };
        if (inputs.aspectRatio) params.aspect_ratio = inputs.aspectRatio;
        if (inputs.prompt && model?.hasPrompt) params.prompt = inputs.prompt;
        if (inputs.characterOrientation) params.character_orientation = inputs.characterOrientation;
        if (inputs.sourceSeconds) params.source_seconds = inputs.sourceSeconds;
        res = await processRecast(apiKey, params);
      }

      if (!res?.url) throw new Error("No video URL returned by API");

      // 3. Does the result keep the source's shape? (free probe)
      let resultMeta = null;
      try { resultMeta = await videoTool("probe", { url: res.url }); } catch { /* not critical */ }

      const genId = res.id || run.swapRequestId || Date.now().toString();
      const entry = {
        id: genId,
        url: res.url,
        prompt: inputs.prompt,
        model: model?.name || inputs.modelId,
        timestamp: new Date().toISOString(),
        sourceUrl: inputs.videoUrl,
        characterUrl: inputs.imageUrl,
        anchorUrl,
        sourceMeta: inputs.sourceMeta || null,
        resultMeta: resultMeta ? { width: resultMeta.width, height: resultMeta.height } : null,
      };

      if (!historyItems) addToInternalHistory(entry);

      // Add to assets
      setAssetResults((prev) => {
        const url = res.url;
        const name = inputs.prompt ? (inputs.prompt.slice(0, 20) + "...") : `Result ${new Date().toLocaleTimeString()}`;
        const exists = prev.some((item) => item.url === url);
        if (exists) return prev;
        return [{ url, name, timestamp: new Date().toISOString() }, ...prev].slice(0, 30);
      });

      if (onGenerationComplete) {
        onGenerationComplete({
          url: res.url,
          model: inputs.modelId,
          prompt: inputs.prompt,
          type: "recast",
        });
      }
    } catch (e) {
      console.error("[RecastStudio]", e);
      setGenerateError(e.message?.slice(0, 80) ?? "Unknown error");
      setTimeout(() => setGenerateError(null), 4000);
      onGenerationError?.(e.message?.slice(0, 120) || "Body swap generation failed");
    } finally {
      if (!paused) clearPendingRun(RUN_KEY);
      setIsGenerating(false);
      setSwapRequestId(null);
      setStage("");
    }
  };

  // Anchor preview actions. Approve sends the paid swap; Redo makes a new
  // anchor with the (possibly edited) direction; Discard drops the run.
  const approveAnchor = () => {
    const run = savePendingRun(RUN_KEY, { anchorApproved: true }) || { ...review, anchorApproved: true };
    executeRun(run);
  };
  const redoAnchor = (direction) => {
    const patch = redoAnchorPatch(review, { directionKey: "prompt", direction, key: newIdempotencyKey() });
    setPrompt(patch.inputs.prompt);
    executeRun(savePendingRun(RUN_KEY, patch) || { ...review, ...patch });
  };
  const discardReview = () => {
    clearPendingRun(RUN_KEY);
    setReview(null);
  };
  // What Approve will cost: the swap alone (the anchor is already paid for).
  const reviewModel = review ? getRecastModelById(review.inputs.modelId) : null;
  const approveCost = review ? formatCostRange(costRange(
    reviewModel?.endpoint,
    reviewModel?.referenceSwap
      ? { duration: referenceSwapDuration(review.inputs.sourceSeconds) }
      : review.inputs.characterOrientation ? { character_orientation: review.inputs.characterOrientation } : {},
    { mediaSeconds: review.inputs.sourceSeconds ?? undefined },
  )) : "";

  // Cancel the swap while it is still queued (a started job keeps running).
  const cancelSwap = async () => {
    if (!swapRequestId) return;
    try {
      const result = await cancelRequest(swapRequestId);
      setCancelNote(result?.cancelled ? "Cancelled; nothing was charged." : result?.reason || "It could not be cancelled.");
    } catch (e) {
      setCancelNote(e.message);
    }
  };

  // Resize a result to the source's exact width × height (free, ffmpeg); the
  // fitted copy becomes a new result and is saved in the Library.
  const matchSourceShape = async (entry) => {
    if (!entry?.sourceMeta) return;
    setFittingId(`${entry.id}:fit`);
    try {
      const fit = await videoTool("fit", { url: entry.url, width: entry.sourceMeta.width, height: entry.sourceMeta.height, mode: "cover", label: entry.model });
      const fitted = {
        ...entry,
        id: `${entry.id}-fit`,
        url: fit.url,
        resultMeta: { width: fit.width, height: fit.height },
        fitted: true,
        timestamp: new Date().toISOString(),
      };
      if (!historyItems) addToInternalHistory(fitted);
    } catch (e) {
      onGenerationError?.(`Match source shape failed: ${e.message?.slice(0, 100)}`);
    } finally {
      setFittingId(null);
    }
  };

  // Put the source video's sound back on a result (free remux; models drop or
  // replace the audio). The copy becomes a new result and is saved in the Library.
  const keepOriginalAudio = async (entry) => {
    if (!entry?.sourceUrl) return;
    setFittingId(`${entry.id}:audio`);
    try {
      const out = await videoTool("remux", { url: entry.url, audioFrom: entry.sourceUrl, label: entry.model });
      if (!historyItems) addToInternalHistory({
        ...entry,
        id: `${entry.id}-audio`,
        url: out.url,
        withSourceAudio: true,
        timestamp: new Date().toISOString(),
      });
    } catch (e) {
      onGenerationError?.(`Keep original audio failed: ${e.message?.slice(0, 100)}`);
    } finally {
      setFittingId(null);
    }
  };

  // ── Dropdown item lists ─────────────────────────────────────────────────────
  const aspectDropdownItems = aspectOptions.map((r) => ({ id: r, name: r }));

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-app-bg relative overflow-hidden">

      {/* ── CENTRAL GALLERY AREA ── */}
      <div className="flex-1 w-full max-w-7xl mx-auto overflow-y-auto custom-scrollbar pb-40 lg:pb-32 px-2">
        {history.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 w-full pt-4 animate-fade-in-up">
            {history.map((entry, idx) => (
              <div
                key={entry.id || idx}
                className="relative group rounded-2xl overflow-hidden border border-white/10 bg-[#0a0a0a] shadow-xl hover:border-primary/50 transition-all duration-300 flex flex-col"
              >
                <video
                  src={entry.url}
                  className="w-full aspect-video object-cover bg-black/40 cursor-pointer hover:opacity-80 transition-opacity"
                  onClick={() => setFullscreenUrl(entry.url)}
                  controls={false}
                  loop
                  muted
                  playsInline
                  onMouseOver={(e) => e.target.play()}
                  onMouseOut={(e) => {
                    e.target.pause();
                    e.target.currentTime = 0;
                  }}
                />

                {/* Overlay actions */}
                <div className="absolute top-2 right-2 flex flex-col gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button
                    type="button"
                    title="Fullscreen"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFullscreenUrl(entry.url);
                    }}
                    className="p-2 bg-black/60 backdrop-blur-md rounded-full text-white hover:bg-primary hover:text-black transition-all border border-white/10"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <polyline points="15 3 21 3 21 9" />
                      <polyline points="9 21 3 21 3 15" />
                      <line x1="21" y1="3" x2="14" y2="10" />
                      <line x1="3" y1="21" x2="10" y2="14" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    title="Download"
                    onClick={(e) => {
                      e.stopPropagation();
                      downloadFile(entry.url, `bodyswap-${entry.id || idx}.mp4`);
                    }}
                    className="p-2 bg-black/60 backdrop-blur-md rounded-full text-white hover:bg-primary hover:text-black transition-all border border-white/10"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    title="Delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirm("Are you sure you want to delete this generated item?")) {
                        setInternalHistory(prev => prev.filter((_, i) => i !== idx));
                      }
                    }}
                    className="p-2 bg-black/60 backdrop-blur-md rounded-full text-red-400 hover:bg-red-500 hover:text-white transition-all border border-white/10"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                      <line x1="10" y1="11" x2="10" y2="17" />
                      <line x1="14" y1="11" x2="14" y2="17" />
                    </svg>
                  </button>
                </div>

                {/* Details */}
                <div className="p-3 bg-black/80 backdrop-blur-sm border-t border-white/5 flex-1 flex flex-col justify-between gap-2">
                  {entry.prompt && (
                    <p className="text-white/70 text-xs line-clamp-2 leading-relaxed" title={entry.prompt}>
                      {entry.prompt}
                    </p>
                  )}
                  <div className="flex items-center justify-between flex-wrap gap-1 mt-1">
                    <span className="text-[10px] font-bold text-primary px-2 py-0.5 bg-primary/10 rounded border border-primary/20 whitespace-nowrap">
                      Body Swap
                    </span>
                    {entry.prompt && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigator.clipboard.writeText(entry.prompt);
                          const btn = e.currentTarget;
                          btn.innerText = "Copied!";
                          setTimeout(() => { btn.innerText = "Copy"; }, 2000);
                        }}
                        className="px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 transition-all border border-white/10"
                        title="Copy prompt"
                      >
                        Copy Prompt
                      </button>
                    )}
                  </div>
                  {/* Compare / anchor / shape / upscale */}
                  <div className="flex items-center flex-wrap gap-1">
                    {entry.sourceUrl && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setCompare({ before: entry.sourceUrl, after: entry.url }); }}
                        className="px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10"
                      >
                        Compare
                      </button>
                    )}
                    {entry.anchorUrl && (
                      <button
                        type="button"
                        title="The first frame the swap started from"
                        onClick={(e) => { e.stopPropagation(); setFullscreenUrl(entry.anchorUrl); }}
                        className="flex items-center gap-1 px-1.5 py-0.5 bg-white/5 hover:bg-primary/20 rounded text-[10px] font-medium text-white/70 border border-white/10"
                      >
                        <img src={entry.anchorUrl} alt="" className="w-4 h-4 rounded-sm object-cover" />
                        Anchor
                      </button>
                    )}
                    {!entry.fitted && aspectDiffers(entry.sourceMeta, entry.resultMeta) && (
                      <button
                        type="button"
                        disabled={fittingId === `${entry.id}:fit`}
                        title={`Result is ${entry.resultMeta.width}×${entry.resultMeta.height}; the source is ${entry.sourceMeta.width}×${entry.sourceMeta.height}. Free.`}
                        onClick={(e) => { e.stopPropagation(); matchSourceShape(entry); }}
                        className="px-2 py-0.5 bg-amber-400/10 hover:bg-amber-400/20 rounded text-[10px] font-medium text-amber-200 border border-amber-300/20 disabled:opacity-50"
                      >
                        {fittingId === `${entry.id}:fit` ? "Fitting…" : "Match source shape"}
                      </button>
                    )}
                    {entry.fitted && <span className="text-[10px] text-white/40">Fitted to source</span>}
                    {entry.sourceUrl && !entry.withSourceAudio && entry.sourceMeta?.hasAudio !== false && (
                      <button
                        type="button"
                        disabled={fittingId === `${entry.id}:audio`}
                        title="Replace the result's sound with the original video's. Free."
                        onClick={(e) => { e.stopPropagation(); keepOriginalAudio(entry); }}
                        className="px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10 disabled:opacity-50"
                      >
                        {fittingId === `${entry.id}:audio` ? "Adding audio…" : "Original audio"}
                      </button>
                    )}
                    {entry.withSourceAudio && <span className="text-[10px] text-white/40">Original audio</span>}
                    <button
                      type="button"
                      title="Open in Video Studio's upscaler"
                      onClick={(e) => { e.stopPropagation(); sendToStudio("video", { videoUrl: entry.url, model: "bytedance-upscale-video", name: "Body swap result" }); }}
                      className="px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10"
                    >
                      Upscale
                    </button>
                    <button
                      type="button"
                      title="Film this result again from another camera angle"
                      onClick={(e) => { e.stopPropagation(); sendToStudio("reshoot", { videoUrl: entry.url, name: "Body swap result" }); }}
                      className="px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10"
                    >
                      Re-shoot
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center h-full animate-fade-in-up transition-all duration-700 min-h-[50vh]">
            {/* Overlapping floating cards (local files or gradient placeholders) */}
            <StudioHeroCards />

            <h1 className="text-2xl sm:text-4xl md:text-5xl font-extrabold tracking-tight mb-4 text-center px-4 flex flex-col items-center">
              <span className="text-white font-black uppercase text-xl sm:text-3xl tracking-wide mb-1 opacity-90">START CREATING WITH</span>
              <span className="text-[#22d3ee] font-black uppercase text-2xl sm:text-4xl sm:mt-1 tracking-tight">
                BODY SWAP STUDIO
              </span>
            </h1>
            <p className="text-white/40 text-xs sm:text-sm font-medium tracking-wide text-center max-w-lg leading-relaxed px-4">
              Swap the character in any video dynamically by choosing a video clip and a target character image.
            </p>
          </div>
        )}
      </div>

      {/* ── BOTTOM PROMPT BAR ── */}
      <PromptComposer>
          {/* Uploads row */}
          <div className="flex items-center gap-2 px-1">
            <div className="flex items-center gap-2">
              {/* Source video */}
              <MediaPickerButton
                accept="video/*"
                label="Video"
                icon={<VideoIcon className="text-white/40 group-hover:text-[#22d3ee] transition-colors" />}
                onUpload={handleVideoPick}
                onClear={() => {
                  setVideoUrl(null);
                  setVideoState(UPLOAD_STATE.IDLE);
                  setVideoName("");
                }}
                uploadState={videoState}
                progress={videoProgress}
                fileName={videoName}
                previewUrl={videoUrl}
                isVideo={true}
              />

              {/* Character image */}
              <MediaPickerButton
                accept="image/*"
                label="Character image"
                icon={<ImageIcon className="text-white/40 group-hover:text-[#22d3ee] transition-colors" />}
                onUpload={handleImageUpload}
                onClear={() => {
                  setImageUrl(null);
                  setImageState(UPLOAD_STATE.IDLE);
                  setImageName("");
                }}
                uploadState={imageState}
                progress={imageProgress}
                fileName={imageName}
                previewUrl={imageUrl}
                isVideo={false}
              />
            </div>

            {/* Prompt textarea */}
            <div className="flex-1 flex flex-col">
              <PromptTextarea
                ref={textareaRef}
                value={prompt}
                onChange={handlePromptInput}
                placeholder="Optional — describe the motion or scene..."
              />
            </div>
          </div>

          {/* Bottom controls row */}
          <PromptFooter>
            <PromptControls>
              {/* Model selector */}
              <div className="relative">
                <button
                  ref={modelBtnRef}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenDropdown(openDropdown === "model" ? null : "model");
                  }}
                  className={promptControlClassName({
                    active: openDropdown === "model",
                  })}
                >
                  <div className="w-3.5 h-3.5 bg-[#22d3ee] rounded-sm flex items-center justify-center">
                    <span className="text-[9px] font-black text-black">R</span>
                  </div>
                  <span className={PROMPT_CONTROL_LABEL_CLASS}>
                    {selectedModel?.name ?? "Select model"}
                  </span>
                  <PromptChevronIcon />
                </button>
                <Dropdown
                  isOpen={openDropdown === "model"}
                  title="Model"
                  items={recastModels}
                  selectedId={selectedModelId}
                  onSelect={handleModelSelect}
                  onClose={() => setOpenDropdown(null)}
                  anchorRef={modelBtnRef}
                  className="w-80 max-w-[calc(100vw-2rem)]"
                />
              </div>

              {/* Aspect ratio selector */}
              {showAspect && (
                <div className="relative">
                  <button
                    ref={aspectBtnRef}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenDropdown(openDropdown === "aspect" ? null : "aspect");
                    }}
                    className={promptControlClassName({
                      active: openDropdown === "aspect",
                    })}
                  >
                    <PromptAspectRatioIcon />
                    <span className={PROMPT_CONTROL_LABEL_CLASS}>
                      {selectedAspectRatio}
                    </span>
                    <PromptChevronIcon />
                  </button>
                  <Dropdown
                    isOpen={openDropdown === "aspect"}
                    title="Aspect Ratio"
                    items={aspectDropdownItems}
                    selectedId={selectedAspectRatio}
                    onSelect={(item) => setSelectedAspectRatio(item.id)}
                    onClose={() => setOpenDropdown(null)}
                    anchorRef={aspectBtnRef}
                  />
                </div>
              )}

              {/* Character Orientation selector */}
              {takesOrientation && (
                <div className="relative">
                  <button
                    ref={orientationBtnRef}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenDropdown(openDropdown === "orientation" ? null : "orientation");
                    }}
                    className={promptControlClassName({
                      active: openDropdown === "orientation",
                    })}
                  >
                    <span className="text-xs font-semibold text-current opacity-50 group-hover:opacity-100 transition-opacity">
                      Orientation:
                    </span>
                    <span className="text-xs font-semibold text-current capitalize">
                      {characterOrientation}
                    </span>
                    <PromptChevronIcon />
                  </button>
                  <Dropdown
                    isOpen={openDropdown === "orientation"}
                    title="Orientation"
                    items={[
                      { id: "image", name: "Image", description: "Use image orientation (Max 10s video)" },
                      { id: "video", name: "Video", description: "Use video orientation (Max 30s video)" },
                    ]}
                    selectedId={characterOrientation}
                    onSelect={(item) => setCharacterOrientation(item.id)}
                    onClose={() => setOpenDropdown(null)}
                    anchorRef={orientationBtnRef}
                    className="w-64"
                  />
                </div>
              )}

              {/* First-frame anchor toggle */}
              <button
                type="button"
                onClick={() => setAnchorOn((v) => !v)}
                title="Put the character into the video's first frame first (image edit, about $0.04), then swap from it. Locks face and outfit early."
                className={promptControlClassName({ active: anchorOn })}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${anchorOn ? "bg-[#22d3ee]" : "bg-white/30"}`} />
                <span className="text-xs font-semibold">Anchor {anchorOn ? "on" : "off"}</span>
              </button>
              {anchorOn && (
                <button
                  type="button"
                  onClick={() => setPreviewAnchor((v) => !v)}
                  title="Show the anchor first and send the paid swap only after you approve it"
                  className={promptControlClassName({ active: previewAnchor })}
                >
                  <span className="text-xs font-semibold">Preview {previewAnchor ? "on" : "off"}</span>
                </button>
              )}

              {/* Source length vs the model's limit */}
              {videoMeta?.duration ? (
                <button
                  type="button"
                  onClick={() => setShowTrim((v) => !v)}
                  title={maxSeconds ? `This model takes up to ${formatSeconds(maxSeconds)}` : "Trim the video"}
                  className={promptControlClassName({ active: showTrim })}
                >
                  <span className={`text-xs font-semibold ${tooLong ? "text-amber-300" : ""}`}>
                    {formatSeconds(videoMeta.duration)}{tooLong ? ` · trim to ≤${formatSeconds(maxSeconds)}` : " · trim"}
                  </span>
                </button>
              ) : null}

              {/* Assets Library selector */}
              <div className="relative">
                <button
                  ref={assetsBtnRef}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpenDropdown(openDropdown === "assets" ? null : "assets");
                  }}
                  className={promptControlClassName({
                    active: openDropdown === "assets",
                  })}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="text-white/50 group-hover:text-[#22d3ee] transition-colors"
                  >
                    <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                    <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                  </svg>
                  <span className="text-xs font-semibold text-white/70 group-hover:text-[#22d3ee] transition-colors">
                    Library
                  </span>
                  <PromptChevronIcon />
                </button>
                {openDropdown === "assets" && (
                  <AssetsDropdown
                    videos={assetVideos}
                    images={assetImages}
                    results={assetResults}
                    onSelectVideo={(url, name) => {
                      setVideoUrl(url);
                      setVideoName(name || "Selected Video");
                      setVideoState(UPLOAD_STATE.READY);
                      setOpenDropdown(null);
                    }}
                    onSelectImage={(url, name) => {
                      setImageUrl(url);
                      setImageName(name || "Selected Image");
                      setImageState(UPLOAD_STATE.READY);
                      setOpenDropdown(null);
                    }}
                    onSelectResultAsVideo={(url, name) => {
                      setVideoUrl(url);
                      setVideoName(name || "Result Video");
                      setVideoState(UPLOAD_STATE.READY);
                      setOpenDropdown(null);
                    }}
                    onDeleteAsset={handleDeleteAsset}
                    setFullscreenUrl={setFullscreenUrl}
                    onClose={() => setOpenDropdown(null)}
                    anchorRef={assetsBtnRef}
                  />
                )}
              </div>
            </PromptControls>

            {/* Generate button */}
            <PromptAction
              onClick={handleGenerate}
              disabled={isGenerating}
            >
              {isGenerating ? (
                <>
                  <span className="animate-spin inline-block text-black">◌</span>{" "}
                  {stage || "Swapping..."}
                </>
              ) : generateError ? (
                `Error: ${generateError}`
              ) : (
                <span className="flex flex-col items-center leading-tight">
                  <span>Swap Body</span>
                  {swapCost && <span className="text-[11px] font-medium opacity-70 whitespace-nowrap">{swapCost}</span>}
                </span>
              )}
            </PromptAction>
          </PromptFooter>
      </PromptComposer>

      {/* ── RUN STATUS: cancel while queued, resume after a reload ── */}
      {(isGenerating && swapRequestId) || cancelNote || interrupted ? (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40 w-[min(32rem,calc(100%-2rem))] rounded-xl border border-white/10 bg-[#0b0b0c] shadow-2xl px-3 py-2 text-[12px] text-white/70 flex items-center gap-3">
          {interrupted ? (
            <>
              <span className="flex-1">
                A swap was interrupted{interrupted.anchorUrl ? " after its anchor image was made (it will be reused)" : ""}. Resume it?
              </span>
              <button type="button" onClick={() => executeRun(interrupted)} className="px-2.5 py-1 rounded-lg font-semibold text-black bg-[#22d3ee]">Resume</button>
              <button type="button" onClick={() => { clearPendingRun(RUN_KEY); setInterrupted(null); }} className="text-white/40 hover:text-white">Discard</button>
            </>
          ) : (
            <>
              <span className="flex-1">{cancelNote || "The swap is sent. You can cancel it while it is still queued."}</span>
              {isGenerating && swapRequestId && !cancelNote && (
                <button type="button" onClick={cancelSwap} className="px-2.5 py-1 rounded-lg border border-white/15 hover:bg-white/[0.06]">Cancel</button>
              )}
              {!isGenerating && cancelNote && (
                <button type="button" onClick={() => setCancelNote(null)} className="text-white/40 hover:text-white">✕</button>
              )}
            </>
          )}
        </div>
      ) : null}

      {/* ── TRIM PANEL ── */}
      {showTrim && videoUrl && videoMeta?.duration ? (
        <div className="absolute bottom-40 left-1/2 -translate-x-1/2 z-40 w-[min(28rem,calc(100%-2rem))]">
          <TrimPanel
            videoUrl={videoUrl}
            duration={videoMeta.duration}
            maxSeconds={maxSeconds || 15}
            onClose={() => setShowTrim(false)}
            onTrimmed={(part) => {
              setVideoUrl(part.url);
              setVideoName(`${videoName || "video"} (part)`);
              setVideoState(UPLOAD_STATE.READY);
              setShowTrim(false);
            }}
          />
        </div>
      ) : null}

      {compare && <CompareSlider before={compare.before} after={compare.after} onClose={() => setCompare(null)} />}

      {review && (
        <AnchorReview
          title={`Check the anchor before the swap · ${reviewModel?.name || "Body Swap"}`}
          frameUrl={review.frameUrl}
          anchorUrl={review.anchorUrl}
          direction={review.inputs.prompt || ""}
          directionLabel="Direction (used for the anchor and the swap)"
          approveLabel={`Approve · swap${approveCost ? ` ${approveCost}` : ""}`}
          tries={review.anchorTries || 1}
          onApprove={approveAnchor}
          onRedo={redoAnchor}
          onDiscard={discardReview}
        />
      )}

      {/* ── FULLSCREEN MEDIA MODAL ── */}
      {fullscreenUrl && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/95 backdrop-blur-sm animate-fade-in"
          onClick={() => setFullscreenUrl(null)}
        >
          <button
            type="button"
            className="absolute top-6 right-6 p-3 bg-white/10 hover:bg-white/20 rounded-full text-white transition-colors border border-white/10"
            onClick={(e) => {
              e.stopPropagation();
              setFullscreenUrl(null);
            }}
          >
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
          {(() => {
            const isImg = fullscreenUrl.match(/\.(jpeg|jpg|gif|png|webp|avif)/i) || 
                          fullscreenUrl.includes("/ai-images/") || 
                          fullscreenUrl.includes("image") || 
                          fullscreenUrl.startsWith("data:image");
            return isImg ? (
              <img
                src={fullscreenUrl}
                alt="Fullscreen Preview"
                className="max-w-[95vw] max-h-[95vh] rounded-2xl shadow-2xl object-contain animate-scale-up"
                onClick={(e) => e.stopPropagation()}
              />
            ) : (
              <video
                src={fullscreenUrl}
                controls
                autoPlay
                loop
                className="max-w-[95vw] max-h-[95vh] rounded-2xl shadow-2xl object-contain animate-scale-up"
                onClick={(e) => e.stopPropagation()}
              />
            );
          })()}
        </div>
      )}
    </div>
  );
}
