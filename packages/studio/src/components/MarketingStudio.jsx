"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { uploadFile, generateMarketingStudioAd } from "../muapi.js";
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
  PromptDurationIcon,
  PromptQualityIcon,
  PromptTextarea,
  promptControlClassName,
  promptMediaButtonClassName,
} from "./prompt/PromptComposer.jsx";
import StudioHeroCards from "./StudioHeroCards.jsx";
import LocalThumb, { localMediaItems } from "./LocalThumb.jsx";

const SCROLLBAR_STYLE = `
  .custom-scrollbar-thin::-webkit-scrollbar {
    height: 4px;
  }
  .custom-scrollbar-thin::-webkit-scrollbar-track {
    background: transparent;
  }
  .custom-scrollbar-thin::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.1);
    border-radius: 10px;
  }
  .custom-scrollbar-thin::-webkit-scrollbar-thumb:hover {
    background: rgba(34, 211, 238, 0.3);
  }
`;

// ── Icons ────────────────────────────────────────────────────────────────────

const CheckSvg = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="4">
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

const PlusSvg = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const CloseSvg = () => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
    <line x1="18" y1="6" x2="6" y2="18" />
    <line x1="6" y1="6" x2="18" y2="18" />
  </svg>
);

const ProductIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M21 8l-2-2H5L3 8v10a2 2 0 002 2h14a2 2 0 002-2V8z" />
    <path d="M3 10h18" />
    <path d="M16 6V4a2 2 0 00-2-2h-4a2 2 0 00-2 2v2" />
  </svg>
);

const AvatarIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
    <circle cx="12" cy="7" r="4" />
  </svg>
);

const RefIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  </svg>
);

const VideoRefIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <polygon points="23 7 16 12 23 17 23 7" />
    <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
  </svg>
);

// ── Assets ───────────────────────────────────────────────────────────────────

// Format cards and avatar presets are our own files under public/marketing/
// (declared in localMedia.manifest.json; generate them with
// `node scripts/generate-thumbnails.mjs --only=marketing`). Nothing here points at
// third-party hosted media, and no reference video is sent unless the user uploads one.
const FORMAT_HINTS = {
  ugc: "authentic handheld smartphone UGC style, creator talking to camera",
  tutorial: "step-by-step how-to tutorial, clear demonstration of the product in use",
  unboxing: "unboxing video, hands opening the package and revealing the product",
  "hyper-motion": "high-energy hyper motion product ad, fast dynamic camera moves",
  "product-review": "honest product review, presenter holding the product and talking to camera",
  "tv-spot": "polished cinematic TV commercial spot",
};

const ASSETS = {
  avatar: localMediaItems("marketing-avatars").map((a) => ({ id: a.id, name: a.label, url: a.url })),
  ugc: localMediaItems("marketing-formats").map((f) => ({ id: f.id, name: f.label, url: f.url, hint: FORMAT_HINTS[f.id] })),
};

// Older saved sessions stored demo URLs from the upstream project's bucket.
const LEGACY_DEMO_MEDIA = /cloudfront\.net\/web-app\//;
const isLegacyDemoUrl = (url) => typeof url === "string" && LEGACY_DEMO_MEDIA.test(url);

const OPTIONS = {
  ratio: ["9:16", "3:4", "4:3", "16:9", "1:1"],
  res: ["720p", "1080p"],
  duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
};

// ── Components ───────────────────────────────────────────────────────────────

function UploadSlot({ icon, url, progress, label, onUpload, onClear, multiple = false, images = [], accept = "image/*", isVideo = false }) {
  const inputRef = useRef(null);
  
  return (
    <div className="relative group/slot flex items-center">
      <div 
        onClick={() => inputRef.current?.click()}
        title={`Upload ${label}`}
        className={promptMediaButtonClassName({
          active: Boolean(url),
          className: "cursor-pointer",
        })}
      >
        <input 
          ref={inputRef} 
          type="file" 
          accept={accept}
          className="hidden" 
          multiple={multiple}
          onChange={(e) => onUpload(e)} 
        />
        
        {progress > 0 && progress < 100 ? (
          <div className="absolute inset-0 bg-black/60 rounded-full flex items-center justify-center z-10">
            <span className="text-[8px] font-black text-primary">{progress}%</span>
          </div>
        ) : url ? (
          <div className="w-full h-full rounded-full overflow-hidden border border-black/20">
            {isVideo ? (
              <video src={url} muted playsInline className="w-full h-full object-cover" />
            ) : (
              <img src={url} className="w-full h-full object-cover" alt={label} />
            )}
          </div>
        ) : (
          <div className="text-white/40 group-hover:text-primary transition-colors">
            {icon}
          </div>
        )}

        {/* Clear Button (Single) */}
        {url && !multiple && (
          <button 
            onClick={(e) => { e.stopPropagation(); onClear(); }}
            className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover/slot:opacity-100 transition-opacity shadow-lg"
          >
            <CloseSvg />
          </button>
        )}
      </div>      
    </div>
  );
}

function Dropdown({ isOpen, title, items, selectedId, onSelect, onClose, tall = false, onPreview = null, thumbSet }) {
  const ref = useRef(null);
  
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <PromptPopover
      ref={ref}
      className="w-[420px] max-w-[calc(100vw-2rem)]"
    >
      <PromptPopoverHeader className="mb-3">{title}</PromptPopoverHeader>
      <div className="grid grid-cols-3 gap-3 max-h-[300px] overflow-y-auto custom-scrollbar pr-1">
        {items.map(item => (
          <div 
            key={item.id}
            onClick={() => onSelect(item)}
            className={`relative rounded overflow-hidden border-2 transition-all group cursor-pointer ${
              selectedId === item.id ? 'border-primary shadow-glow' : 'border-white/5 hover:border-white/20'
            }`}
          >
            {onPreview && (
              <button
                type="button"
                title="Enlarge preview"
                onClick={(e) => {
                  e.stopPropagation();
                  onPreview(item);
                }}
                className="absolute top-1.5 left-1.5 w-6 h-6 bg-black/60 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 hover:bg-[#22d3ee] hover:text-black transition-all border border-white/10 z-20 text-white"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  <line x1="11" y1="8" x2="11" y2="14" />
                  <line x1="8" y1="11" x2="14" y2="11" />
                </svg>
              </button>
            )}

            <div className={`w-full ${tall ? "aspect-[3/4]" : "aspect-square"} group-hover:scale-105 transition-all duration-500`}>
              <LocalThumb set={thumbSet} id={item.id} src={item.url} label={item.name} />
            </div>
            <div className={`absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent flex items-end p-2 transition-opacity ${item.url ? "opacity-0 group-hover:opacity-100" : "opacity-0"}`}>
              <span className="text-[9px] font-black text-white uppercase tracking-tight">{item.name}</span>
            </div>
            {selectedId === item.id && (
              <div className="absolute top-1.5 right-1.5 w-4 h-4 bg-primary rounded-full flex items-center justify-center shadow-lg">
                <CheckSvg />
              </div>
            )}
          </div>
        ))}
      </div>
    </PromptPopover>
  );
}

function SimpleDropdown({ isOpen, title, options, selected, onSelect, onClose }) {
  const ref = useRef(null);
  
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    window.addEventListener("click", handler);
    return () => window.removeEventListener("click", handler);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <PromptPopover
      ref={ref}
    >
      <PromptPopoverHeader>{title}</PromptPopoverHeader>
      <PromptMenuList>
      {options.map(opt => (
        <PromptMenuItem
          key={opt}
          selected={selected === opt}
          onClick={() => { onSelect(opt); onClose(); }}
        >
          {opt}
        </PromptMenuItem>
      ))}
      </PromptMenuList>
    </PromptPopover>
  );
}

// ── Main Component ───────────────────────────────────────────────────────────

export default function MarketingStudio({ apiKey, droppedFiles, onFilesHandled, onGenerationComplete, onGenerationError, historyItems }) {
  const PERSIST_KEY = "hg_marketing_studio_persistent";
  
  const [prompt, setPrompt] = useState("");
  const [productImage, setProductImage] = useState(null);
  const [avatarImage, setAvatarImage] = useState(null);
  const [avatarPresetId, setAvatarPresetId] = useState(null);
  const [additionalImages, setAdditionalImages] = useState([]);
  // Optional reference clip. Only a file the user uploads is ever sent.
  const [referenceVideo, setReferenceVideo] = useState(null);
  
  const [params, setParams] = useState({
    ratio: "9:16",
    format: ASSETS.ugc[0].id,
    res: "1080p",
    duration: 5
  });

  const [localHistory, setLocalHistory] = useState([]);
  const history = historyItems ?? localHistory;
  const [isGenerating, setIsGenerating] = useState(false);
  const [dropdown, setDropdown] = useState(null); // 'format' | 'avatar' | 'ratio' | 'res' | 'duration'
  const [uploadProgress, setUploadProgress] = useState({ product: 0, avatar: 0, additional: 0, video: 0 });
  const [fullscreenUrl, setFullscreenUrl] = useState(null);
  const [previewAvatar, setPreviewAvatar] = useState(null);
  const [slideDirection, setSlideDirection] = useState("next"); // 'next' | 'prev'

  const textareaRef = useRef(null);
  const presetUploadsRef = useRef({}); // avatar preset id -> uploaded fal URL

  // ── Persistence ───────────────────────────────────────────────────────────

  useEffect(() => {
    try {
      const stored = localStorage.getItem(PERSIST_KEY);
      if (stored) {
        const data = JSON.parse(stored);
        if (data.prompt) setPrompt(data.prompt);
        if (data.params) {
          // Drop the old default reference clip (videoUrl) and name-based formats.
          const { videoUrl, ...rest } = data.params;
          const format = ASSETS.ugc.find(f => f.id === rest.format || f.name === rest.format)?.id || ASSETS.ugc[0].id;
          setParams(prev => ({ ...prev, ...rest, format }));
        }
        if (data.productImage) setProductImage(data.productImage);
        if (data.avatarImage && !isLegacyDemoUrl(data.avatarImage)) {
          setAvatarImage(data.avatarImage);
          if (data.avatarPresetId) setAvatarPresetId(data.avatarPresetId);
        }
        if (data.referenceVideo && !isLegacyDemoUrl(data.referenceVideo)) setReferenceVideo(data.referenceVideo);
        if (data.additionalImages) setAdditionalImages(data.additionalImages.filter(u => !isLegacyDemoUrl(u)));
        if (data.localHistory) setLocalHistory(data.localHistory);
        else if (data.history) setLocalHistory(data.history);
      }
    } catch (err) { console.warn("Load failed", err); }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      const state = { prompt, params, productImage, avatarImage, avatarPresetId, referenceVideo, additionalImages, localHistory };
      localStorage.setItem(PERSIST_KEY, JSON.stringify(state));
    }, 500);
    return () => clearTimeout(timer);
  }, [prompt, params, productImage, avatarImage, avatarPresetId, referenceVideo, additionalImages, localHistory]);

  // ── Handlers ───────────────────────────────────────────────────────────────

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

  const handleUpload = async (e, target) => {
    const files = Array.from(e.target.files);
    if (!files.length) return;
    
    if (target === 'additional') {
      const remaining = 6 - additionalImages.length;
      const toUpload = files.slice(0, remaining);
      for (const file of toUpload) {
        try {
          const url = await uploadFile(apiKey, file, (pct) => setUploadProgress(p => ({ ...p, additional: pct })));
          setAdditionalImages(prev => [...prev, url].slice(0, 6));
        } catch (err) { alert(err.message); }
      }
    } else {
      const file = files[0];
      try {
        const url = await uploadFile(apiKey, file, (pct) => setUploadProgress(p => ({ ...p, [target]: pct })));
        if (target === 'product') setProductImage(url);
        else if (target === 'video') setReferenceVideo(url);
        else { setAvatarImage(url); setAvatarPresetId(null); }
      } catch (err) { alert(err.message); }
    }
    setUploadProgress(p => ({ ...p, [target]: 0 }));
    e.target.value = "";
  };

  // Avatar presets are local files; the generator needs a public URL, so the
  // picked preset is uploaded to our fal storage once and that URL is reused.
  const selectAvatarPreset = async (preset) => {
    if (!preset?.url) {
      alert(`The "${preset?.name || "avatar"}" preset image has not been generated yet. Run scripts/generate-thumbnails.mjs --only=marketing, or upload your own avatar.`);
      return;
    }
    const cached = presetUploadsRef.current[preset.id];
    if (cached) {
      setAvatarImage(cached);
      setAvatarPresetId(preset.id);
      return;
    }
    try {
      setUploadProgress(p => ({ ...p, avatar: 1 }));
      const res = await fetch(preset.url);
      if (!res.ok) throw new Error(`Could not load avatar preset (${res.status})`);
      const blob = await res.blob();
      const ext = preset.url.split(".").pop() || "jpg";
      const file = new File([blob], `avatar-${preset.id}.${ext}`, { type: blob.type || "image/jpeg" });
      const url = await uploadFile(apiKey, file, (pct) => setUploadProgress(p => ({ ...p, avatar: Math.max(1, pct) })));
      presetUploadsRef.current[preset.id] = url;
      setAvatarImage(url);
      setAvatarPresetId(preset.id);
    } catch (err) {
      alert(err.message);
    } finally {
      setUploadProgress(p => ({ ...p, avatar: 0 }));
    }
  };

  const selectedAvatarPreset = avatarPresetId ? ASSETS.avatar.find(a => a.id === avatarPresetId) : null;
  const selectedFormat = ASSETS.ugc.find(f => f.id === params.format) || ASSETS.ugc[0];

  const handleGenerate = async () => {
    if (!prompt.trim()) return alert("Please enter an ad script.");
    if (!productImage) return alert("Please upload a product image.");

    setIsGenerating(true);
    try {
      const result = await generateMarketingStudioAd(apiKey, {
        prompt: selectedFormat?.hint ? `${prompt.trim()}\n\nFormat: ${selectedFormat.hint}.` : prompt,
        aspect_ratio: params.ratio,
        duration: params.duration,
        resolution: params.res,
        images_list: [productImage, avatarImage, ...additionalImages].filter(Boolean),
        video_files: referenceVideo ? [referenceVideo] : []
      });

      if (result?.url) {
        const entry = {
          id: Date.now(),
          url: result.url,
          prompt,
          format: selectedFormat?.name,
          timestamp: new Date().toISOString()
        };
        if (!historyItems) {
          setLocalHistory(prev => [entry, ...prev]);
        }
        setFullscreenUrl(result.url);
        onGenerationComplete?.({ url: result.url, type: "video" });
      }
    } catch (err) {
      onGenerationError?.(err.message?.slice(0, 120) || "Marketing generation failed");
    } finally {
      setIsGenerating(false);
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────

  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-app-bg relative overflow-hidden">
      <style>{SCROLLBAR_STYLE}</style>
      
      {/* ── MAIN CONTENT AREA ── */}
      <div className="flex-1 w-full max-w-7xl mx-auto overflow-y-auto custom-scrollbar pb-40 lg:pb-32 px-2">
        {history.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 w-full pt-4 animate-fade-in-up">
            {history.map(entry => (
              <div key={entry.id} className="relative group rounded-lg overflow-hidden border border-white/10 bg-[#0a0a0a] shadow-xl hover:border-primary/50 transition-all duration-300 flex flex-col">
                <video 
                  src={entry.url} 
                  className="w-full aspect-video object-cover cursor-pointer hover:opacity-80 transition-opacity" 
                  onClick={() => setFullscreenUrl(entry.url)}
                  muted loop onMouseOver={e => e.target.play()} onMouseOut={e => { e.target.pause(); e.target.currentTime = 0; }}
                />
                
                {/* Actions Overlay */}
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
                    onClick={(e) => { e.stopPropagation(); downloadFile(entry.url, `marketing-ad-${entry.id}.mp4`); }}
                    className="p-2 bg-black/60 backdrop-blur-md rounded-full text-white hover:bg-primary hover:text-black transition-all border border-white/10"
                    title="Download"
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
                        if (!historyItems) {
                          setLocalHistory(prev => prev.filter(h => h.id !== entry.id));
                        }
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

                <div className="p-3 bg-black/80 backdrop-blur-sm border-t border-white/5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[9px] font-black text-primary px-2 py-0.5 bg-primary/10 rounded border border-primary/20 uppercase tracking-tighter">
                      Marketing Studio
                    </span>
                    {entry.format && (
                      <span className="text-[9px] text-white/40 font-bold">{entry.format}</span>
                    )}
                  </div>
                  {entry.prompt && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigator.clipboard.writeText(entry.prompt);
                        const btn = e.currentTarget;
                        btn.innerText = "Copied!";
                        setTimeout(() => { btn.innerText = "Copy Prompt"; }, 2000);
                      }}
                      className="px-2 py-1 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 transition-all border border-white/10"
                    >
                      Copy Prompt
                    </button>
                  )}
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
                MARKETING STUDIO
              </span>
            </h1>
            <p className="text-white/40 text-xs sm:text-sm font-medium tracking-wide text-center max-w-lg leading-relaxed px-4">
              Describe your scene, upload your product, and watch high-converting AI video ads come to life.
            </p>
          </div>
        )}
      </div>

      {/* ── BOTTOM PROMPT BAR ── */}
      <PromptComposer>
          {additionalImages.length > 0 && (
            <div className="flex items-center gap-1.5">
              {additionalImages.map((img, idx) => (
                <div key={idx} className="relative group/img flex-shrink-0">
                  <img src={img} className="w-9 h-9 rounded-full object-cover border border-white/10" />
                  <button 
                    onClick={() => setAdditionalImages(prev => prev.filter((_, i) => i !== idx))}
                    className="absolute -top-1 -right-1 w-3.5 h-3.5 bg-black/80 text-white rounded-full flex items-center justify-center opacity-0 group-hover/img:opacity-100 transition-opacity border border-white/10"
                  >
                    <CloseSvg />
                  </button>
                </div>
              ))}
            </div>
          )}
          {/* Top Row: Full-width Textarea */}
          <div className="w-full relative">
            <PromptTextarea
              ref={textareaRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe your ad script... Use @image1 for product, @image2 for avatar."
            />
          </div>

          {/* Bottom Row: Uploads + Controls + Generate */}
          <PromptFooter>
            <PromptControls>
              
              {/* Asset Uploads Group */}
              <div className="flex items-center gap-1.5 pr-3 border-r border-white/10">
                <UploadSlot 
                  label="Product" 
                  icon={<ProductIcon />} 
                  url={productImage} 
                  progress={uploadProgress.product} 
                  onUpload={(e) => handleUpload(e, 'product')} 
                  onClear={() => setProductImage(null)} 
                />
                <UploadSlot 
                  label="Avatar" 
                  icon={<AvatarIcon />} 
                  url={avatarImage} 
                  progress={uploadProgress.avatar} 
                  onUpload={(e) => handleUpload(e, 'avatar')} 
                  onClear={() => setAvatarImage(null)} 
                />
                <UploadSlot 
                  label="References" 
                  icon={<RefIcon />} 
                  url={additionalImages[0]} 
                  progress={uploadProgress.additional} 
                  multiple 
                  images={additionalImages}
                  onUpload={(e) => handleUpload(e, 'additional')} 
                  onClear={(idx) => {
                    if (idx !== undefined) {
                      setAdditionalImages(prev => prev.filter((_, i) => i !== idx));
                    } else {
                      setAdditionalImages([]);
                    }
                  }} 
                />
                <UploadSlot 
                  label="Reference video (optional)" 
                  icon={<VideoRefIcon />} 
                  url={referenceVideo} 
                  progress={uploadProgress.video} 
                  accept="video/*"
                  isVideo
                  onUpload={(e) => handleUpload(e, 'video')} 
                  onClear={() => setReferenceVideo(null)} 
                />
              </div>

              {/* Format Button */}
              <div className="relative">
                <button
                  onClick={(e) => { e.stopPropagation(); setDropdown(dropdown === 'format' ? null : 'format'); }}
                  className={promptControlClassName({
                    active: dropdown === "format",
                  })}
                >
                  <div className="w-4 h-4 bg-primary/10 rounded flex items-center justify-center border border-primary/20">
                    <span className="text-[8px] font-black text-primary uppercase">U</span>
                  </div>
                  <span className={PROMPT_CONTROL_LABEL_CLASS}>{selectedFormat?.name}</span>
                  <PromptChevronIcon />
                </button>
                <Dropdown 
                  isOpen={dropdown === 'format'} 
                  title="Video Format Presets"
                  items={ASSETS.ugc} 
                  selectedId={params.format}
                  onSelect={(item) => setParams({ ...params, format: item.id })}
                  onClose={() => setDropdown(null)}
                  thumbSet="marketing-formats"
                  tall
                />
              </div>

              {/* Avatar Preset Button */}
              <div className="relative flex items-center gap-1.5">
                <button
                  onClick={(e) => { e.stopPropagation(); setDropdown(dropdown === 'avatar' ? null : 'avatar'); }}
                  className={promptControlClassName({
                    active: dropdown === "avatar",
                  })}
                >
                  <div className="w-4 h-4 rounded-full overflow-hidden border border-white/20 shadow-inner flex items-center justify-center text-white/50">
                    {avatarImage ? (
                      <img src={avatarImage} className="w-full h-full object-cover" alt="" />
                    ) : (
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                    )}
                  </div>
                  <span className={PROMPT_CONTROL_LABEL_CLASS}>
                    {uploadProgress.avatar > 0 ? "Uploading..." : selectedAvatarPreset?.name || (avatarImage ? "Custom Avatar" : "Select Avatar")}
                  </span>
                  <PromptChevronIcon />
                </button>

                {avatarImage && (
                  <button
                    type="button"
                    title="Enlarge selected avatar"
                    onClick={(e) => {
                      e.stopPropagation();
                      const currentAvatar = selectedAvatarPreset;
                      if (currentAvatar) {
                        setPreviewAvatar(currentAvatar);
                      } else {
                        setPreviewAvatar({ id: "custom", name: "Custom Uploaded Avatar", url: avatarImage });
                      }
                    }}
                    className={promptControlClassName({
                      iconOnly: true,
                      className: "text-white/40 hover:text-[#22d3ee]",
                    })}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <circle cx="11" cy="11" r="8" />
                      <line x1="21" y1="21" x2="16.65" y2="16.65" />
                      <line x1="11" y1="8" x2="11" y2="14" />
                      <line x1="8" y1="11" x2="14" y2="11" />
                    </svg>
                  </button>
                )}

                <Dropdown 
                  isOpen={dropdown === 'avatar'} 
                  title="Avatar Presets"
                  items={ASSETS.avatar} 
                  selectedId={avatarPresetId}
                  onSelect={(item) => selectAvatarPreset(item)}
                  onPreview={(item) => setPreviewAvatar(item)}
                  onClose={() => setDropdown(null)}
                  thumbSet="marketing-avatars"
                />
              </div>

              {/* Simple Controls */}
              {['ratio', 'res', 'duration'].map(key => (
                <div key={key} className="relative">
                  <button
                    onClick={(e) => { e.stopPropagation(); setDropdown(dropdown === key ? null : key); }}
                    className={promptControlClassName({
                      active: dropdown === key,
                      className:
                        dropdown === key
                          ? "text-xs font-semibold text-[#22d3ee]"
                          : "text-xs font-semibold text-white/70",
                    })}
                  >
                    {key === "ratio" ? (
                      <PromptAspectRatioIcon />
                    ) : key === "res" ? (
                      <PromptQualityIcon />
                    ) : (
                      <PromptDurationIcon />
                    )}
                    <span className={PROMPT_CONTROL_LABEL_CLASS}>
                      {key === "duration" ? `${params[key]}s` : params[key]}
                    </span>
                  </button>
                  <SimpleDropdown 
                    isOpen={dropdown === key} 
                    title={
                      key === "ratio"
                        ? "Aspect Ratio"
                        : key === "res"
                          ? "Resolution"
                          : "Duration"
                    }
                    options={OPTIONS[key]} 
                    selected={params[key]} 
                    onSelect={(val) => setParams({ ...params, [key]: val })} 
                    onClose={() => setDropdown(null)} 
                  />
                </div>
              ))}
            </PromptControls>

            <PromptAction
              onClick={handleGenerate}
              disabled={isGenerating}
            >
              {isGenerating ? (
                <>
                  <span className="animate-spin inline-block text-black">◌</span>
                  Generating...
                </>
              ) : (
                <span>Launch</span>
              )}
            </PromptAction>
          </PromptFooter>
      </PromptComposer>

      {/* Fullscreen Preview */}
      {fullscreenUrl && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/95 backdrop-blur-sm animate-fade-in" onClick={() => setFullscreenUrl(null)}>
          <button className="absolute top-6 right-6 p-3 bg-white/10 hover:bg-white/20 rounded-full text-white border border-white/10 transition-colors shadow-2xl"><CloseSvg /></button>
          <video src={fullscreenUrl} controls autoPlay className="max-w-[95vw] max-h-[95vh] rounded-lg shadow-4xl animate-scale-up" onClick={e => e.stopPropagation()} />
        </div>
      )}

      {/* ── AVATAR FULLSCREEN PREVIEW MODAL ── */}
      {previewAvatar && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 backdrop-blur-md animate-fade-in select-none"
          onClick={() => setPreviewAvatar(null)}
        >
          {/* Close button (cross) in the right corner */}
          <button
            type="button"
            className="absolute top-6 right-6 p-3 bg-white/10 hover:bg-white/20 rounded-full text-white transition-colors border border-white/10 z-50 animate-fade-in"
            onClick={(e) => {
              e.stopPropagation();
              setPreviewAvatar(null);
            }}
          >
            <CloseSvg />
          </button>

          {/* Inject dynamic CSS animation keyframes */}
          <style>{`
            @keyframes slide-in-next {
              0% {
                transform: translateX(80px) scale(0.95);
                filter: blur(4px);
                opacity: 0.5;
              }
              100% {
                transform: translateX(0) scale(1);
                filter: blur(0);
                opacity: 1;
              }
            }
            @keyframes slide-in-prev {
              0% {
                transform: translateX(-80px) scale(0.95);
                filter: blur(4px);
                opacity: 0.5;
              }
              100% {
                transform: translateX(0) scale(1);
                filter: blur(0);
                opacity: 1;
              }
            }
            .animate-slide-next {
              animation: slide-in-next 350ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
            }
            .animate-slide-prev {
              animation: slide-in-prev 350ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
            }
          `}</style>

          {/* Left Arrow Button */}
          {previewAvatar.id !== "custom" && (
            <button
              type="button"
              className="absolute left-6 p-4 bg-white/5 hover:bg-white/10 hover:text-primary rounded-full text-white transition-all border border-white/10 z-50"
              onClick={(e) => {
                e.stopPropagation();
                const currentIndex = ASSETS.avatar.findIndex(a => a.id === previewAvatar.id);
                if (currentIndex !== -1) {
                  const prevAvatar = ASSETS.avatar[(currentIndex - 1 + ASSETS.avatar.length) % ASSETS.avatar.length];
                  setSlideDirection("prev");
                  setPreviewAvatar(prevAvatar);
                }
              }}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
          )}

          {/* Right Arrow Button */}
          {previewAvatar.id !== "custom" && (
            <button
              type="button"
              className="absolute right-6 p-4 bg-white/5 hover:bg-white/10 hover:text-primary rounded-full text-white transition-all border border-white/10 z-50"
              onClick={(e) => {
                e.stopPropagation();
                const currentIndex = ASSETS.avatar.findIndex(a => a.id === previewAvatar.id);
                if (currentIndex !== -1) {
                  const nextAvatar = ASSETS.avatar[(currentIndex + 1) % ASSETS.avatar.length];
                  setSlideDirection("next");
                  setPreviewAvatar(nextAvatar);
                }
              }}
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          )}

          {/* Enlarged Image Card and side displays */}
          <div className="flex items-center gap-6 md:gap-12 max-w-[95vw] justify-center relative">
            {/* Previous Avatar Card (Left side) */}
            {previewAvatar.id !== "custom" && (
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  const currentIndex = ASSETS.avatar.findIndex(a => a.id === previewAvatar.id);
                  if (currentIndex !== -1) {
                    const prevAvatar = ASSETS.avatar[(currentIndex - 1 + ASSETS.avatar.length) % ASSETS.avatar.length];
                    setSlideDirection("prev");
                    setPreviewAvatar(prevAvatar);
                  }
                }}
                className="hidden md:flex flex-col items-center opacity-50 hover:opacity-60 scale-75 hover:scale-80 transition-all duration-300 cursor-pointer select-none max-w-[15vw] max-h-[50vh] rounded-xl overflow-hidden border border-white/5 bg-[#0d0d0f]/50"
              >
                {(() => {
                  const prev = ASSETS.avatar[(ASSETS.avatar.findIndex(a => a.id === previewAvatar.id) - 1 + ASSETS.avatar.length) % ASSETS.avatar.length];
                  return (
                    <div className="w-[12vw] aspect-[3/4]">
                      <LocalThumb set="marketing-avatars" id={prev.id} src={prev.url} label={prev.name} alt="Previous Avatar" />
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Main Active Avatar Card */}
            <div
              key={previewAvatar.id}
              className={`relative flex flex-col items-center max-w-[90vw] md:max-w-[45vw] max-h-[85vh] z-10 ${
                slideDirection === "next" ? "animate-slide-next" : "animate-slide-prev"
              }`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="relative rounded-2xl overflow-hidden border border-white/10 bg-[#0d0d0f] shadow-2xl">
                {previewAvatar.url ? (
                  <img
                    src={previewAvatar.url}
                    alt={previewAvatar.name}
                    className="max-w-[80vw] md:max-w-[40vw] max-h-[70vh] md:max-h-[65vh] object-contain"
                  />
                ) : (
                  <div className="w-[70vw] md:w-[30vw] max-w-[360px] aspect-[3/4]">
                    <LocalThumb set="marketing-avatars" id={previewAvatar.id} label={`${previewAvatar.name} — not generated yet`} />
                  </div>
                )}
                
                {/* Overlay with Name of the Avatar */}
                <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-4 pt-10 flex flex-col items-center justify-end gap-3">
                  <h2 className="text-xl font-black text-white tracking-wide uppercase">
                    {previewAvatar.name}
                  </h2>
                  
                  {/* Select button on the enlarged image */}
                  <button
                    type="button"
                    onClick={() => {
                      if (previewAvatar.id === "custom") setAvatarImage(previewAvatar.url);
                      else selectAvatarPreset(previewAvatar);
                      setPreviewAvatar(null);
                      setDropdown(null);
                    }}
                    className="bg-[#22d3ee] text-black px-6 py-2.5 rounded-full font-bold text-sm hover:opacity-95 hover:scale-105 active:scale-95 transition-all flex items-center justify-center gap-1.5 shadow-lg shadow-[#22d3ee]/20"
                  >
                    <CheckSvg />
                    Select Avatar
                  </button>
                </div>
              </div>
            </div>

            {/* Next Avatar Card (Right side) */}
            {previewAvatar.id !== "custom" && (
              <div
                onClick={(e) => {
                  e.stopPropagation();
                  const currentIndex = ASSETS.avatar.findIndex(a => a.id === previewAvatar.id);
                  if (currentIndex !== -1) {
                    const nextAvatar = ASSETS.avatar[(currentIndex + 1) % ASSETS.avatar.length];
                    setSlideDirection("next");
                    setPreviewAvatar(nextAvatar);
                  }
                }}
                className="hidden md:flex flex-col items-center opacity-50 hover:opacity-60 scale-75 hover:scale-80 transition-all duration-300 cursor-pointer select-none max-w-[15vw] max-h-[50vh] rounded-xl overflow-hidden border border-white/5 bg-[#0d0d0f]/50"
              >
                {(() => {
                  const next = ASSETS.avatar[(ASSETS.avatar.findIndex(a => a.id === previewAvatar.id) + 1) % ASSETS.avatar.length];
                  return (
                    <div className="w-[12vw] aspect-[3/4]">
                      <LocalThumb set="marketing-avatars" id={next.id} src={next.url} label={next.name} alt="Next Avatar" />
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
