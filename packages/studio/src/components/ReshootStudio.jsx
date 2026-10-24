"use client";

// Re-shoot: the same clip from a new camera angle (see ../reshoot.js).
// Pick a source clip (2–15 s), an angle preset and optional direction; the
// first frame is re-drawn from the new angle (the anchor) and MiniMax H3
// films the clip from it: "New angle" animates the anchor with the clip's
// action in words (Claude describes it), "Match motion" uses the clip itself
// as the reference (closer motion, but the camera tends to stay put). Results get the same tools as Body
// Swap: compare, original audio, match source shape, upscale. The run is saved
// after each step so a reload resumes it instead of paying twice.

import { useEffect, useRef, useState } from "react";
import { uploadFile, videoTool, generateImage, reshootVideo, resumeRequest, cancelRequest } from "../muapi.js";
import { useHandoff, sendToStudio } from "../handoff.js";
import { useLeaveGuard, newIdempotencyKey, savePendingRun, loadPendingRun, clearPendingRun } from "../runGuard.js";
import { costRange, addRanges, formatCostRange } from "../pricing.js";
import { maxInputSeconds, aspectDiffers, formatSeconds, referenceSwapDuration, anchorAwaitsReview, redoAnchorPatch, ANCHOR_MODEL, ANCHOR_RESOLUTION } from "../videoParts.js";
import { ANGLE_PRESETS, DEFAULT_ANGLE, RESHOOT_MODES, DEFAULT_MODE, reshootMode, anglePreset, reangleFramePrompt, reshootPrompt, reshootFromFramePrompt } from "../reshoot.js";
import CompareSlider from "./CompareSlider.jsx";
import TrimPanel from "./TrimPanel.jsx";
import AnchorReview from "./AnchorReview.jsx";
import {
  PromptAction,
  PromptComposer,
  PromptControls,
  PromptFooter,
  PromptTextarea,
  promptControlClassName,
} from "./prompt/PromptComposer.jsx";

const PERSIST_KEY = "hg_reshoot_studio_v1";
const RUN_KEY = "hg_reshoot_pending_run_v1";
const MIN_SOURCE_SECONDS = 2;
const CHIP = "px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10 disabled:opacity-50";

export default function ReshootStudio({ apiKey, onGenerationComplete, onGenerationError }) {
  const [videoUrl, setVideoUrl] = useState(null);
  const [videoName, setVideoName] = useState("");
  const [videoMeta, setVideoMeta] = useState(null);
  const [uploading, setUploading] = useState(0); // upload progress %, 0 = idle
  const [angle, setAngle] = useState(DEFAULT_ANGLE);
  const [direction, setDirection] = useState("");
  const [anchorOn, setAnchorOn] = useState(true); // match-motion mode only; "New angle" always anchors
  const [mode, setMode] = useState(DEFAULT_MODE);
  // Preview: stop once the re-angled frame exists; H3 waits for Approve.
  const [previewAnchor, setPreviewAnchor] = useState(true);
  const [review, setReview] = useState(null); // the paused run
  // "New angle": the clip's action in words, written by Claude from the frames
  // and editable before anything is paid for.
  const [action, setAction] = useState("");
  const [actionFor, setActionFor] = useState(null); // the source URL `action` describes
  const [describing, setDescribing] = useState(false);
  const [history, setHistory] = useState([]);

  const [isGenerating, setIsGenerating] = useState(false);
  const [stage, setStage] = useState("");
  const [requestId, setRequestId] = useState(null);
  const [cancelNote, setCancelNote] = useState(null);
  const [interrupted, setInterrupted] = useState(null);
  const [showTrim, setShowTrim] = useState(false);
  const [compare, setCompare] = useState(null);
  const [busyTool, setBusyTool] = useState(null); // `${entry.id}:${tool}`
  const [fullscreenUrl, setFullscreenUrl] = useState(null);
  const fileRef = useRef(null);
  const [loaded, setLoaded] = useState(false); // saved state applied; saving may start
  const checkedPendingRun = useRef(false);

  // ── Persistence ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (checkedPendingRun.current) return; // once, even under StrictMode's double effects
    checkedPendingRun.current = true;
    try {
      const data = JSON.parse(localStorage.getItem(PERSIST_KEY) || "null");
      if (data) {
        if (data.videoUrl) { setVideoUrl(data.videoUrl); setVideoName(data.videoName || ""); }
        if (data.angle) setAngle(data.angle);
        if (typeof data.anchorOn === "boolean") setAnchorOn(data.anchorOn);
        if (data.mode) setMode(reshootMode(data.mode).id);
        if (typeof data.previewAnchor === "boolean") setPreviewAnchor(data.previewAnchor);
        if (data.action) { setAction(data.action); setActionFor(data.actionFor || null); }
        if (Array.isArray(data.history)) setHistory(data.history);
      }
    } catch { /* start fresh */ }
    setLoaded(true);
    const run = loadPendingRun(RUN_KEY);
    if (run?.inputs) {
      if (run.requestId) executeRun(run);
      else if (anchorAwaitsReview(run)) setReview(run);
      else setInterrupted(run);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify({ videoUrl, videoName, angle, anchorOn, mode, previewAnchor, action, actionFor, history: history.slice(0, 30) }));
    } catch { /* storage full */ }
  }, [loaded, videoUrl, videoName, angle, anchorOn, mode, previewAnchor, action, actionFor, history]);

  // Length and size of the source (free probe).
  useEffect(() => {
    setVideoMeta(null);
    setShowTrim(false);
    if (!videoUrl || !/^https:\/\//.test(videoUrl)) return undefined;
    let live = true;
    videoTool("probe", { url: videoUrl }).then((meta) => live && setVideoMeta(meta)).catch(() => {});
    return () => { live = false; };
  }, [videoUrl]);

  const describe = async (url = videoUrl) => {
    if (!url) return;
    setDescribing(true);
    try {
      const out = await videoTool("describe", { url });
      setAction(out.action);
      setActionFor(url);
    } catch (e) {
      onGenerationError?.(`Could not describe the clip: ${e.message?.slice(0, 100)}`);
    } finally {
      setDescribing(false);
    }
  };

  // A new source in "New angle" mode gets described once (about a cent).
  useEffect(() => {
    if (!loaded || mode !== "frame" || !videoUrl || !/^https:\/\//.test(videoUrl) || actionFor === videoUrl) return;
    setAction("");
    describe(videoUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, mode, videoUrl]);

  useHandoff("reshoot", (payload) => {
    if (payload.videoUrl) {
      setVideoUrl(payload.videoUrl);
      setVideoName(payload.name || "From another studio");
    }
  });

  useLeaveGuard(isGenerating);

  const shotModel = reshootMode(mode).model;
  const anchoring = mode === "frame" || anchorOn;
  const maxSeconds = maxInputSeconds(shotModel);
  const tooLong = Boolean(videoMeta?.duration && maxSeconds && videoMeta.duration > maxSeconds + 0.05);
  const tooShort = Boolean(videoMeta?.duration && videoMeta.duration < MIN_SOURCE_SECONDS);
  const price = formatCostRange(addRanges(
    costRange(shotModel, { duration: referenceSwapDuration(videoMeta?.duration) }),
    anchoring ? costRange(ANCHOR_MODEL, { resolution: ANCHOR_RESOLUTION, images_list: ["frame"] }) : null,
  ));

  const onFile = async (file) => {
    if (!file) return;
    if (file.size > 100 * 1024 * 1024) {
      onGenerationError?.("Video exceeds the 100 MB limit.");
      return;
    }
    setUploading(1);
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUploading(Math.max(1, pct)));
      setVideoUrl(url);
      setVideoName(file.name);
    } catch (e) {
      onGenerationError?.(`Upload failed: ${e.message}`);
    } finally {
      setUploading(0);
    }
  };

  // ── Run ────────────────────────────────────────────────────────────────────
  const handleReshoot = () => {
    if (!videoUrl) return onGenerationError?.("Pick a source video first.");
    if (tooLong) return setShowTrim(true);
    if (tooShort) return onGenerationError?.(`The source must be at least ${MIN_SOURCE_SECONDS} seconds long.`);
    clearPendingRun(RUN_KEY);
    const inputs = {
      videoUrl,
      angle,
      direction,
      mode,
      anchorOn: anchoring,
      previewAnchor: anchoring && previewAnchor,
      action: mode === "frame" && actionFor === videoUrl ? action.trim() : "",
      sourceSeconds: videoMeta?.duration ?? null,
      sourceMeta: videoMeta ? { width: videoMeta.width, height: videoMeta.height, hasAudio: videoMeta.hasAudio } : null,
    };
    executeRun(savePendingRun(RUN_KEY, { startedAt: Date.now(), inputs, anchorKey: newIdempotencyKey(), shotKey: newIdempotencyKey() }) || { inputs });
  };

  const executeRun = async (initial) => {
    let run = initial;
    const save = (patch) => { run = savePendingRun(RUN_KEY, patch) || { ...run, ...patch }; };
    const { inputs } = run;
    const fromFrame = inputs.mode === "frame";
    if (fromFrame && inputs.action && !run.action) save({ action: inputs.action });
    setInterrupted(null);
    setReview(null);
    setIsGenerating(true);
    setCancelNote(null);
    let paused = false;
    try {
      // 0. "New angle" needs the clip's action in words (Claude, about a cent).
      if (fromFrame && !run.action) {
        setStage("Reading the action…");
        save({ action: (await videoTool("describe", { url: inputs.videoUrl })).action });
      }

      // 1. Re-angle the first frame. Match motion goes on without it if it fails;
      //    "New angle" can't (the frame is the new angle).
      let anchorUrl = run.anchorUrl || null;
      if (inputs.anchorOn && !anchorUrl && !run.anchorSkipped) {
        try {
          let anchor;
          if (run.anchorRequestId) {
            setStage("Re-angling the first frame…");
            anchor = await resumeRequest(run.anchorRequestId, 150);
          } else {
            if (!run.frameUrl) {
              setStage("Grabbing the first frame…");
              save({ frameUrl: (await videoTool("frame", { url: inputs.videoUrl, at: 0 })).url });
            }
            setStage("Re-angling the first frame…");
            anchor = await generateImage(apiKey, {
              model: ANCHOR_MODEL,
              prompt: reangleFramePrompt(inputs.angle, inputs.direction),
              images_list: [run.frameUrl],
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
          if (fromFrame) throw new Error(`Could not re-angle the first frame: ${anchorError.message}`);
          console.warn("[ReshootStudio] anchor skipped:", anchorError);
          save({ anchorSkipped: true });
        }
      }
      if (fromFrame && !anchorUrl) throw new Error("Could not re-angle the first frame");

      // Preview on: stop here until the new frame is approved (or redone).
      if (anchorAwaitsReview({ ...run, anchorUrl })) {
        paused = true;
        setReview({ ...run, anchorUrl });
        return;
      }

      // 2. Re-film the clip from the new angle.
      setStage("Re-shooting…");
      let res;
      if (run.requestId) {
        setRequestId(run.requestId);
        res = await resumeRequest(run.requestId);
      } else {
        res = await reshootVideo(apiKey, {
          model: reshootMode(inputs.mode).model,
          video_url: inputs.videoUrl,
          image_url: anchorUrl || undefined,
          prompt: fromFrame
            ? reshootFromFramePrompt(inputs.angle, run.action, inputs.direction)
            : reshootPrompt(inputs.angle, inputs.direction, { hasAnchor: Boolean(anchorUrl) }),
          source_seconds: inputs.sourceSeconds,
          idempotencyKey: run.shotKey,
          onRequestId: (id) => { save({ requestId: id }); setRequestId(id); },
        });
      }
      if (!res?.url) throw new Error("No video URL returned by API");

      let resultMeta = null;
      try { resultMeta = await videoTool("probe", { url: res.url }); } catch { /* not critical */ }
      const entry = {
        id: res.id || run.requestId || Date.now().toString(),
        url: res.url,
        angle: inputs.angle,
        mode: reshootMode(inputs.mode).id,
        action: run.action || null,
        direction: inputs.direction,
        sourceUrl: inputs.videoUrl,
        anchorUrl,
        sourceMeta: inputs.sourceMeta,
        resultMeta: resultMeta ? { width: resultMeta.width, height: resultMeta.height } : null,
        timestamp: new Date().toISOString(),
      };
      setHistory((prev) => [entry, ...prev].slice(0, 30));
      onGenerationComplete?.({ url: res.url, model: reshootMode(inputs.mode).model, prompt: anglePreset(inputs.angle).label, type: "video" });
    } catch (e) {
      console.error("[ReshootStudio]", e);
      onGenerationError?.(e.message?.slice(0, 120) || "Re-shoot failed");
    } finally {
      if (!paused) clearPendingRun(RUN_KEY);
      setIsGenerating(false);
      setRequestId(null);
      setStage("");
    }
  };

  // Anchor preview actions (see AnchorReview).
  const approveAnchor = () => executeRun(savePendingRun(RUN_KEY, { anchorApproved: true }) || { ...review, anchorApproved: true });
  const redoAnchor = (text) => {
    const patch = redoAnchorPatch(review, { directionKey: "direction", direction: text, key: newIdempotencyKey() });
    setDirection(patch.inputs.direction);
    executeRun(savePendingRun(RUN_KEY, patch) || { ...review, ...patch });
  };
  const discardReview = () => {
    clearPendingRun(RUN_KEY);
    setReview(null);
  };
  const approveCost = review
    ? formatCostRange(costRange(reshootMode(review.inputs.mode).model, { duration: referenceSwapDuration(review.inputs.sourceSeconds) }))
    : "";

  const cancel = async () => {
    try {
      const result = await cancelRequest(requestId);
      setCancelNote(result?.cancelled ? "Cancelled; nothing was charged." : result?.reason || "It could not be cancelled.");
    } catch (e) {
      setCancelNote(e.message);
    }
  };

  // Free follow-ups on a result (ffmpeg on the server, saved in the Library).
  const runTool = async (entry, tool) => {
    setBusyTool(`${entry.id}:${tool}`);
    try {
      const out = tool === "audio"
        ? await videoTool("remux", { url: entry.url, audioFrom: entry.sourceUrl, label: "Re-shoot" })
        : await videoTool("fit", { url: entry.url, width: entry.sourceMeta.width, height: entry.sourceMeta.height, mode: "cover", label: "Re-shoot" });
      setHistory((prev) => [{
        ...entry,
        id: `${entry.id}-${tool}`,
        url: out.url,
        ...(tool === "audio" ? { withSourceAudio: true } : { fitted: true, resultMeta: { width: out.width, height: out.height } }),
        timestamp: new Date().toISOString(),
      }, ...prev].slice(0, 30));
    } catch (e) {
      onGenerationError?.(`${tool === "audio" ? "Keep original audio" : "Match source shape"} failed: ${e.message?.slice(0, 100)}`);
    } finally {
      setBusyTool(null);
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-app-bg relative overflow-hidden">
      <div className="flex-1 w-full max-w-7xl mx-auto overflow-y-auto custom-scrollbar pb-[26rem] px-2">
        {history.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 w-full pt-4">
            {history.map((entry) => (
              <div key={entry.id} className="relative group rounded-2xl overflow-hidden border border-white/10 bg-[#0a0a0a] shadow-xl flex flex-col">
                <video
                  src={entry.url}
                  className="w-full aspect-video object-cover bg-black/40 cursor-pointer"
                  onClick={() => setFullscreenUrl(entry.url)}
                  loop
                  muted
                  playsInline
                  onMouseOver={(e) => e.target.play()}
                  onMouseOut={(e) => { e.target.pause(); e.target.currentTime = 0; }}
                />
                <div className="p-3 space-y-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2 py-0.5 rounded bg-primary/10 border border-primary/20 text-[10px] font-semibold text-primary">Re-shoot</span>
                    <span className="text-[11px] text-white/60">{anglePreset(entry.angle).label} · {reshootMode(entry.mode || "motion").label}</span>
                    {entry.direction && <span className="text-[11px] text-white/40 truncate max-w-[12rem]" title={entry.direction}>· {entry.direction}</span>}
                  </div>
                  {entry.action && <p className="text-[11px] text-white/40 line-clamp-2" title={entry.action}>{entry.action}</p>}
                  <div className="flex items-center flex-wrap gap-1">
                    <button type="button" className={CHIP} onClick={() => setCompare({ before: entry.sourceUrl, after: entry.url })}>Compare</button>
                    {entry.anchorUrl && (
                      <button type="button" title="The re-angled first frame" className={`${CHIP} flex items-center gap-1`} onClick={() => setFullscreenUrl(entry.anchorUrl)}>
                        <img src={entry.anchorUrl} alt="" className="w-4 h-4 rounded-sm object-cover" />
                        Anchor
                      </button>
                    )}
                    {!entry.withSourceAudio && entry.sourceMeta?.hasAudio !== false && (
                      <button type="button" title="Replace the result's sound with the original's. Free." disabled={busyTool === `${entry.id}:audio`} className={CHIP} onClick={() => runTool(entry, "audio")}>
                        {busyTool === `${entry.id}:audio` ? "Adding audio…" : "Original audio"}
                      </button>
                    )}
                    {!entry.fitted && aspectDiffers(entry.sourceMeta, entry.resultMeta) && (
                      <button type="button" title="Scale and crop to the source's size. Free." disabled={busyTool === `${entry.id}:fit`} className={CHIP} onClick={() => runTool(entry, "fit")}>
                        {busyTool === `${entry.id}:fit` ? "Fitting…" : "Match source shape"}
                      </button>
                    )}
                    <button type="button" className={CHIP} onClick={() => sendToStudio("video", { videoUrl: entry.url, model: "bytedance-upscale-video", name: "Re-shoot result" })}>Upscale</button>
                    <button type="button" className={CHIP} onClick={() => sendToStudio("body-swap", { videoUrl: entry.url, videoName: "Re-shoot result" })}>Swap a character</button>
                    <button type="button" className={CHIP} onClick={() => { setVideoUrl(entry.url); setVideoName("Re-shoot result"); }}>Re-shoot again</button>
                    <button type="button" className={`${CHIP} ml-auto`} onClick={() => setHistory((prev) => prev.filter((e) => e.id !== entry.id))}>Remove</button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center h-full min-h-[50vh] text-center px-6">
            <h2 className="text-2xl md:text-3xl font-black tracking-tight text-white">RE-SHOOT</h2>
            <p className="mt-2 max-w-md text-sm text-white/45">
              Film a clip again from a new camera angle: the same people, action and timing, seen from somewhere else.
            </p>
          </div>
        )}
      </div>

      {/* Run status: resume after a reload, cancel while queued */}
      {interrupted || (isGenerating && requestId) || cancelNote ? (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40 w-[min(32rem,calc(100%-2rem))] rounded-xl border border-white/10 bg-[#0b0b0c] shadow-2xl px-3 py-2 text-[12px] text-white/70 flex items-center gap-3">
          {interrupted ? (
            <>
              <span className="flex-1">A re-shoot was interrupted{interrupted.anchorUrl ? " after its new first frame was made (it will be reused)" : ""}. Resume it?</span>
              <button type="button" onClick={() => executeRun(interrupted)} className="px-2.5 py-1 rounded-lg font-semibold text-black bg-[#22d3ee]">Resume</button>
              <button type="button" onClick={() => { clearPendingRun(RUN_KEY); setInterrupted(null); }} className="text-white/40 hover:text-white">Discard</button>
            </>
          ) : (
            <>
              <span className="flex-1">{cancelNote || "The re-shoot is sent. You can cancel it while it is still queued."}</span>
              {isGenerating && requestId && !cancelNote && (
                <button type="button" onClick={cancel} className="px-2.5 py-1 rounded-lg border border-white/15 hover:bg-white/[0.06]">Cancel</button>
              )}
              {!isGenerating && cancelNote && <button type="button" onClick={() => setCancelNote(null)} className="text-white/40 hover:text-white">✕</button>}
            </>
          )}
        </div>
      ) : null}

      <PromptComposer>
        {/* Source clip */}
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="relative w-20 h-12 shrink-0 rounded-lg border border-white/10 overflow-hidden bg-white/[0.03] hover:border-[#22d3ee]/50"
            title={videoName || "Pick a source video"}
          >
            {videoUrl ? (
              <video src={videoUrl} muted playsInline className="w-full h-full object-cover" />
            ) : (
              <span className="text-[10px] text-white/50">{uploading ? `${uploading}%` : "+ Video"}</span>
            )}
          </button>
          <input ref={fileRef} type="file" accept="video/*" className="hidden" onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
          <PromptTextarea
            value={direction}
            onChange={(e) => setDirection(e.target.value)}
            placeholder="Optional: anything else about the new shot (e.g. 'keep the patient in frame')"
          />
        </div>

        {/* "New angle": what happens, in words (editable) */}
        {mode === "frame" && videoUrl && (
          <div className="pt-3">
            <div className="flex items-center justify-between pb-1">
              <span className="text-[10px] uppercase tracking-wider text-white/40">What happens · written from the frames, fix anything it got wrong</span>
              <button type="button" disabled={describing} onClick={() => describe()} className="text-[11px] text-white/45 hover:text-white disabled:opacity-40">
                {describing ? "Describing…" : "Describe again"}
              </button>
            </div>
            <textarea
              value={action}
              onChange={(e) => { setAction(e.target.value); setActionFor(videoUrl); }}
              rows={3}
              placeholder={describing ? "Reading the clip…" : "Describe the action: who does what, in order"}
              className="w-full resize-none rounded-lg bg-white/[0.03] border border-white/10 px-3 py-2 text-[12px] leading-snug text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#22d3ee]/40"
            />
          </div>
        )}

        {/* Angle presets */}
        <div className="flex flex-wrap gap-1.5 pt-3">
          {ANGLE_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              title={p.words}
              onClick={() => setAngle(p.id)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${angle === p.id ? "border-[#22d3ee]/60 bg-[#22d3ee]/10 text-[#22d3ee]" : "border-white/10 bg-white/[0.03] text-white/60 hover:text-white"}`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <PromptFooter className="mt-3">
          <PromptControls>
            <div className="flex rounded-xl border border-white/10 overflow-hidden">
              {RESHOOT_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  title={m.hint}
                  onClick={() => setMode(m.id)}
                  className={`px-3 py-2 text-xs font-semibold ${mode === m.id ? "bg-[#22d3ee]/15 text-[#22d3ee]" : "text-white/55 hover:text-white"}`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {mode !== "frame" && <button
              type="button"
              onClick={() => setAnchorOn((v) => !v)}
              title="Re-draw the first frame from the new angle first (image edit, about $0.04), then re-film from it. Gives the model a clear target."
              className={promptControlClassName({ active: anchorOn })}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${anchorOn ? "bg-[#22d3ee]" : "bg-white/30"}`} />
              <span className="text-xs font-semibold">Anchor {anchorOn ? "on" : "off"}</span>
            </button>}
            {anchoring && (
              <button
                type="button"
                onClick={() => setPreviewAnchor((v) => !v)}
                title="Show the re-angled frame first and send the paid video only after you approve it"
                className={promptControlClassName({ active: previewAnchor })}
              >
                <span className="text-xs font-semibold">Preview {previewAnchor ? "on" : "off"}</span>
              </button>
            )}
            {videoMeta?.duration ? (
              <button
                type="button"
                onClick={() => setShowTrim((v) => !v)}
                title={`Re-shoot takes ${MIN_SOURCE_SECONDS}–${maxSeconds} s`}
                className={promptControlClassName({ active: showTrim })}
              >
                <span className={`text-xs font-semibold ${tooLong || tooShort ? "text-amber-300" : ""}`}>
                  {formatSeconds(videoMeta.duration)}{tooLong ? ` · trim to ≤${formatSeconds(maxSeconds)}` : " · trim"}
                </span>
              </button>
            ) : null}
            <span className="text-[11px] text-white/35 px-1">MiniMax H3 · 768p</span>
          </PromptControls>
          <PromptAction onClick={handleReshoot} disabled={isGenerating || uploading > 0 || (mode === "frame" && describing)}>
            {isGenerating ? (
              <>
                <span className="animate-spin inline-block text-black">◌</span> {stage || "Re-shooting…"}
              </>
            ) : (
              <span className="flex flex-col items-center leading-tight">
                <span>Re-shoot</span>
                {price && <span className="text-[11px] font-medium opacity-70 whitespace-nowrap">{price}</span>}
              </span>
            )}
          </PromptAction>
        </PromptFooter>
      </PromptComposer>

      {showTrim && videoUrl && videoMeta?.duration ? (
        <div className="absolute bottom-56 left-1/2 -translate-x-1/2 z-40 w-[min(28rem,calc(100%-2rem))]">
          <TrimPanel
            videoUrl={videoUrl}
            duration={videoMeta.duration}
            maxSeconds={maxSeconds}
            onClose={() => setShowTrim(false)}
            onTrimmed={(part) => {
              setVideoUrl(part.url);
              setVideoName(`${videoName || "video"} (part)`);
              setShowTrim(false);
            }}
          />
        </div>
      ) : null}

      {compare && <CompareSlider before={compare.before} after={compare.after} onClose={() => setCompare(null)} />}
      {review && (
        <AnchorReview
          title={`Check the new angle before filming · ${anglePreset(review.inputs.angle).label}`}
          frameUrl={review.frameUrl}
          anchorUrl={review.anchorUrl}
          direction={review.inputs.direction || ""}
          directionLabel="Direction (used for the frame and the video)"
          approveLabel={`Approve · film it${approveCost ? ` ${approveCost}` : ""}`}
          tries={review.anchorTries || 1}
          onApprove={approveAnchor}
          onRedo={redoAnchor}
          onDiscard={discardReview}
        />
      )}
      {fullscreenUrl && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/95" onClick={() => setFullscreenUrl(null)}>
          {/\.(png|jpe?g|webp)(\?|$)/i.test(fullscreenUrl)
            ? <img src={fullscreenUrl} alt="" className="max-w-[90vw] max-h-[90vh] rounded-xl" />
            : <video src={fullscreenUrl} controls autoPlay className="max-w-[90vw] max-h-[90vh] rounded-xl" />}
        </div>
      )}
    </div>
  );
}
