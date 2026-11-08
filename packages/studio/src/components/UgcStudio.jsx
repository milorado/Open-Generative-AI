"use client";

// UGC Ads: a product brief → Claude writes short ad scripts with alternative
// hooks (honesty rules: the presenter is AI and never claims to have used the
// product) → an AI creator (one photo + a HeyGen stock voice) speaks each hook
// and each body as separate clips → Assemble cuts hook + body + end card into
// a 9:16 ad with speech captions and an "AI-generated" label. Logic in
// ../ugc.js; the writer is /api/ugc/scripts. Only the clips are paid (HeyGen,
// $0.10 per second); a reused hook or body is never made twice.

import { useEffect, useRef, useState } from "react";
import { uploadFile, processLipSync, generateI2I, assembleVideo, resumeRequest } from "../muapi.js";
import { listLibrary } from "../library/client.js";
import { sendToStudio } from "../handoff.js";
import { useLeaveGuard, newIdempotencyKey } from "../runGuard.js";
import { estimateCost } from "../pricing.js";
import {
  DEFAULT_VOICE, TALKING_STYLES, LENGTHS, TONES, UGC_LIMITS, BEATS,
  normalizeBrief, briefErrors, scriptIssues, isBlocked, bodyText, adSeconds,
  plannedClips, clipsCost, assembleRequest, ugcVoices, wordCount, targetWords, aRollParams, clipKey,
} from "../ugc.js";

const PERSIST_KEY = "hg_ugc_studio_v1";
const SCRIPTS_URL = "/api/ugc/scripts";
const HOLD_MODEL = "nano-banana-2.1-edit";
const HOLD_PROMPT = "Image 1 is a person, image 2 is a product. Make a vertical selfie-style phone video frame of the person from image 1 holding the product from image 2 at chest height, label towards the camera, looking into the lens with a relaxed, natural expression, mouth closed, in a bright casual home setting. Keep the person's face, hair, skin and clothing exactly; keep the product's shape, colours and label exactly. Photorealistic, natural light, no text.";

const CHIP = "px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10 disabled:opacity-50";
const FIELD = "rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/25 focus:outline-none focus:border-primary/50";
const INPUT = `w-full ${FIELD}`;
const LABEL = "text-[10px] font-bold uppercase tracking-wider text-white/40";
const SEG = (on) => `px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${on ? "bg-primary/20 text-primary border-primary/30" : "border-white/10 text-white/60 hover:text-white"}`;
const CARD = "rounded-2xl border border-white/10 bg-[#0a0a0a] p-4 flex flex-col gap-3";
const BTN = "px-3 py-2 rounded-lg text-[12px] font-bold text-black bg-[#22d3ee] hover:brightness-110 disabled:opacity-40";
const BTN_GHOST = "px-3 py-2 rounded-lg text-[12px] font-semibold border border-white/10 text-white/80 hover:bg-white/5 disabled:opacity-40";

const EMPTY_BRIEF = { productName: "", whatItDoes: "", claims: "", reviews: "", offer: "", audience: "", pain: "", tone: TONES[0].id, length: 20, scripts: 2, hooks: 3, notes: "" };
const EMPTY_CREATOR = { imageUrl: "", baseImageUrl: "", voice: DEFAULT_VOICE, style: TALKING_STYLES[0] };
const usd = (n) => (n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);

// Library media lives at /api/media/… on this server, which HeyGen can't
// fetch: re-upload the local copy to fal storage (free).
async function publicUrl(apiKey, item) {
  const res = await fetch(item.url);
  if (!res.ok) throw new Error(`Could not read that image (${res.status})`);
  const blob = await res.blob();
  return uploadFile(apiKey, new File([blob], `${item.id}.${(blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg")}`, { type: blob.type || "image/jpeg" }));
}

export default function UgcStudio({ apiKey, onGenerationComplete, onGenerationError }) {
  const [brief, setBrief] = useState(EMPTY_BRIEF);
  const [creator, setCreator] = useState(EMPTY_CREATOR);
  const [productImage, setProductImage] = useState("");
  const [scripts, setScripts] = useState([]);
  const [notes, setNotes] = useState("");
  const [picks, setPicks] = useState({}); // scriptId -> [hook index]
  const [clips, setClipsState] = useState({}); // clipKey -> { status, url, requestId, idem, error, text }
  const [variants, setVariants] = useState([]);
  const [music, setMusic] = useState(null);
  const [aiLabel, setAiLabel] = useState(true);
  const [busy, setBusy] = useState(null); // "scripts" | "hold" | "make" | "upload"
  const [error, setError] = useState(null);
  const [writer, setWriter] = useState(null); // { available, reason? }
  const [picker, setPicker] = useState(null); // "creator" | "product" | "music"
  const [pickerItems, setPickerItems] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const clipsRef = useRef({});
  const fileRef = useRef(null);
  const uploadTarget = useRef(null);

  useLeaveGuard(busy === "make" || busy === "hold");

  const setClip = (key, patch) => {
    clipsRef.current = { ...clipsRef.current, [key]: { ...clipsRef.current[key], ...patch } };
    setClipsState(clipsRef.current);
  };
  const setVariant = (id, patch) => setVariants((prev) => prev.map((v) => (v.id === id ? { ...v, ...patch } : v)));

  // ── Persistence and resume ─────────────────────────────────────────────────
  useEffect(() => {
    try {
      const data = JSON.parse(localStorage.getItem(PERSIST_KEY) || "null");
      if (data) {
        if (data.brief) setBrief({ ...EMPTY_BRIEF, ...data.brief });
        if (data.creator) setCreator({ ...EMPTY_CREATOR, ...data.creator });
        if (typeof data.productImage === "string") setProductImage(data.productImage);
        if (Array.isArray(data.scripts)) setScripts(data.scripts);
        if (typeof data.notes === "string") setNotes(data.notes);
        if (data.picks) setPicks(data.picks);
        if (data.music) setMusic(data.music);
        if (typeof data.aiLabel === "boolean") setAiLabel(data.aiLabel);
        if (Array.isArray(data.variants)) setVariants(data.variants.map((v) => (v.status === "assembling" || v.status === "waiting" ? { ...v, status: "idle" } : v)));
        if (data.clips) {
          clipsRef.current = data.clips;
          setClipsState(data.clips);
          // Clips that were being made when the page closed: pick the result up
          // by request id (nothing is sent again); unsent ones keep their
          // idempotency key, so making them again is never billed twice.
          for (const [key, clip] of Object.entries(data.clips)) {
            if (clip.status !== "running") continue;
            if (!clip.requestId) {
              setClip(key, { status: "failed", error: "Interrupted before it was sent; make again." });
              continue;
            }
            resumeRequest(clip.requestId)
              .then((res) => (res?.url ? setClip(key, { status: "done", url: res.url }) : setClip(key, { status: "failed", error: "No video came back", idem: null })))
              .catch((e) => setClip(key, { status: "failed", error: e.message, idem: null }));
          }
        }
      }
    } catch { /* corrupt or blocked storage */ }
    setLoaded(true);
    fetch(SCRIPTS_URL)
      .then((r) => (r.ok ? r.json() : { available: false }))
      .then((d) => setWriter(d.available ? { available: true } : { available: false, reason: "The script writer needs ANTHROPIC_API_KEY on the server." }))
      .catch(() => setWriter({ available: false, reason: "Could not reach the script writer." }));
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify({ brief, creator, productImage, scripts, notes, picks, clips, variants, music, aiLabel }));
    } catch { /* storage full or blocked */ }
  }, [loaded, brief, creator, productImage, scripts, notes, picks, clips, variants, music, aiLabel]);

  // ── Brief and scripts ──────────────────────────────────────────────────────
  const normBrief = normalizeBrief(brief);
  const briefProblems = briefErrors(normBrief);
  const setB = (patch) => setBrief((b) => ({ ...b, ...patch }));

  const writeScripts = async () => {
    setBusy("scripts");
    setError(null);
    try {
      const res = await fetch(SCRIPTS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brief: normBrief }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The script writer failed (${res.status})`);
      setScripts(data.scripts);
      setNotes(data.notes || "");
      setPicks(Object.fromEntries(data.scripts.map((s) => [s.id, [0]])));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  // Edits keep the text as typed (spaces, empty lines); clips use it trimmed.
  const editScript = (id, fn) => setScripts((prev) => prev.map((s) => (s.id === id ? fn(structuredClone(s)) : s)));
  const togglePick = (id, i) => setPicks((p) => {
    const cur = p[id] || [];
    return { ...p, [id]: cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i].sort() };
  });

  // ── Creator and product images ─────────────────────────────────────────────
  const openPicker = (kind) => {
    setPicker((p) => (p === kind ? null : kind));
    setPickerItems([]);
    listLibrary({ kind: kind === "music" ? "audio" : "image", limit: 24 })
      .then((d) => setPickerItems(d.items || []))
      .catch((e) => setError(e.message));
  };
  const usePicked = async (item) => {
    const kind = picker;
    setPicker(null);
    if (kind === "music") return setMusic({ url: item.url, itemId: item.id, name: item.title || item.prompt?.slice(0, 40) || item.model || "Music" });
    setBusy("upload");
    try {
      const url = await publicUrl(apiKey, item);
      if (kind === "creator") setCreator((c) => ({ ...c, imageUrl: url, baseImageUrl: "" }));
      else setProductImage(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const upload = async (file) => {
    const kind = uploadTarget.current;
    if (!file.type.startsWith("image/")) return setError("Upload an image.");
    setBusy("upload");
    try {
      const url = await uploadFile(apiKey, file);
      if (kind === "creator") setCreator((c) => ({ ...c, imageUrl: url, baseImageUrl: "" }));
      else setProductImage(url);
    } catch (e) {
      setError(`Upload failed: ${e.message}`);
    } finally {
      setBusy(null);
    }
  };
  const pickFile = (kind) => {
    uploadTarget.current = kind;
    fileRef.current?.click();
  };

  // The creator holding the product: one image edit, so the ad shows it.
  const holdProduct = async () => {
    setBusy("hold");
    setError(null);
    try {
      const base = creator.baseImageUrl || creator.imageUrl;
      const res = await generateI2I(apiKey, { model: HOLD_MODEL, prompt: HOLD_PROMPT, images_list: [base, productImage], aspect_ratio: "9:16", resolution: "1k", idempotencyKey: newIdempotencyKey() });
      const url = res?.url || res?.outputs?.[0];
      if (!url) throw new Error("The image edit returned nothing");
      setCreator((c) => ({ ...c, baseImageUrl: base, imageUrl: url }));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const holdCost = estimateCost(HOLD_MODEL, { aspect_ratio: "9:16", resolution: "1k" }).usd || 0;

  // ── Making the ads ─────────────────────────────────────────────────────────
  const plan = plannedClips(scripts, picks, creator);
  const todo = plan.clips.filter((c) => clipsRef.current[c.key]?.status !== "done");
  const cost = clipsCost(todo, creator);
  const blocked = scripts.filter((s) => (picks[s.id] || []).length && isBlocked(scriptIssues(s, normBrief)));
  const isMade = (id) => variants.some((p) => p.id === id && p.status === "done");
  const pending = plan.variants.filter((v) => !isMade(v.id));
  const canMake = creator.imageUrl && pending.length && !blocked.length && !busy;

  const runClip = async (clip) => {
    const idem = clipsRef.current[clip.key]?.idem || newIdempotencyKey();
    setClip(clip.key, { status: "running", text: clip.text, role: clip.role, idem, error: null, requestId: null });
    try {
      const res = await processLipSync(apiKey, {
        ...aRollParams(clip.text, creator),
        idempotencyKey: idem,
        onRequestId: (requestId) => setClip(clip.key, { requestId }),
      });
      const url = res?.url || res?.outputs?.[0];
      if (!url) throw new Error("HeyGen returned no video");
      setClip(clip.key, { status: "done", url });
    } catch (e) {
      // A new key next time: the gateway would otherwise replay this failure.
      setClip(clip.key, { status: "failed", error: e.message, idem: null });
    }
  };

  const assembleOne = async (v) => {
    const hook = clipsRef.current[v.hookKey];
    const body = clipsRef.current[v.bodyKey];
    if (hook?.status !== "done" || body?.status !== "done") {
      setVariant(v.id, { status: "failed", error: `The ${hook?.status !== "done" ? "hook" : "body"} clip failed: ${(hook?.status !== "done" ? hook : body)?.error || "make again"}` });
      return;
    }
    const script = scripts.find((s) => s.id === v.scriptId);
    setVariant(v.id, { status: "assembling", error: null });
    try {
      const out = await assembleVideo(assembleRequest({
        hookUrl: hook.url, bodyUrl: body.url, cta: script.cta, music, aiLabel,
        label: `UGC · ${normBrief.productName} · ${script.angle} · hook ${v.hookIndex + 1}`,
      }));
      setVariant(v.id, { status: "done", url: out.url, warnings: out.warnings || [], seconds: out.duration });
      onGenerationComplete?.({ url: out.url, type: "video", model: "UGC Ads", prompt: script.hooks[v.hookIndex] });
    } catch (e) {
      setVariant(v.id, { status: "failed", error: e.message });
    }
  };

  const makeAds = async () => {
    setBusy("make");
    setError(null);
    const wanted = pending.map((v) => {
      const script = scripts.find((s) => s.id === v.scriptId);
      return { ...v, angle: script.angle, hook: script.hooks[v.hookIndex], status: "waiting", error: null, url: null };
    });
    setVariants((prev) => [...wanted.filter((w) => !prev.some((p) => p.id === w.id && p.status === "done")), ...prev.filter((p) => !wanted.some((w) => w.id === p.id) || p.status === "done")]);
    try {
      await Promise.all(todo.map(runClip));
      for (const v of wanted) await assembleOne(v);
      const failed = Object.values(clipsRef.current).filter((c) => c.status === "failed").length;
      if (failed) onGenerationError?.(`${failed} UGC clip${failed > 1 ? "s" : ""} failed`);
    } finally {
      setBusy(null);
    }
  };

  const clipStatus = (key) => clips[key]?.status;
  const done = variants.filter((v) => v.status === "done");

  return (
    <div className="w-full h-full overflow-y-auto overflow-x-hidden bg-[#030303] text-white custom-scrollbar">
      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
      <div className="max-w-7xl mx-auto px-4 py-4 sm:py-6 flex flex-col gap-4 pb-24">
        <header className="min-w-0">
          <h2 className="text-lg font-bold">UGC Ads</h2>
          <p className="text-xs text-white/40">A product brief → honest scripts with A/B hooks → an AI creator speaks them → finished 9:16 ads with captions. Each hook is its own short clip, so extra hooks cost cents, not a whole ad.</p>
        </header>

        {error && (
          <div className="text-[11px] rounded-lg px-3 py-2 border flex justify-between gap-2 text-red-300 bg-red-500/10 border-red-500/20">
            <span className="break-words min-w-0">{error}</span>
            <button type="button" className="text-white/40 hover:text-white shrink-0" onClick={() => setError(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] gap-4 items-start">
          {/* Brief */}
          <section className={CARD}>
            <span className={LABEL}>1 · Brief</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input className={INPUT} value={brief.productName} maxLength={UGC_LIMITS.name} placeholder="Product name (spelled as it should be said)" onChange={(e) => setB({ productName: e.target.value })} />
              <input className={INPUT} value={brief.offer} maxLength={UGC_LIMITS.line} placeholder="Offer / call to action (e.g. 20% off this week)" onChange={(e) => setB({ offer: e.target.value })} />
            </div>
            <textarea className={`${INPUT} min-h-[60px]`} value={brief.whatItDoes} maxLength={UGC_LIMITS.text} placeholder="What it does, concretely (who it's for, how it works)" onChange={(e) => setB({ whatItDoes: e.target.value })} />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <textarea className={`${INPUT} min-h-[72px]`} value={brief.claims} placeholder={"Claims we may make, one per line\n(only these get said)"} onChange={(e) => setB({ claims: e.target.value })} />
              <textarea className={`${INPUT} min-h-[72px]`} value={brief.reviews} placeholder={"Real customer reviews, one per line (optional)\nWithout them, no social proof is written"} onChange={(e) => setB({ reviews: e.target.value })} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input className={INPUT} value={brief.audience} maxLength={UGC_LIMITS.line} placeholder="Audience (e.g. new parents)" onChange={(e) => setB({ audience: e.target.value })} />
              <input className={INPUT} value={brief.pain} maxLength={UGC_LIMITS.line} placeholder="Their pain (e.g. no time to cook)" onChange={(e) => setB({ pain: e.target.value })} />
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex items-center gap-1"><span className="text-[11px] text-white/50 mr-1">Length</span>{LENGTHS.map((l) => <button key={l} type="button" className={SEG(Number(brief.length) === l)} onClick={() => setB({ length: l })}>{l}s</button>)}</div>
              <div className="flex items-center gap-1"><span className="text-[11px] text-white/50 mr-1">Scripts</span>{[1, 2, 3].map((n) => <button key={n} type="button" className={SEG(Number(brief.scripts) === n)} onClick={() => setB({ scripts: n })}>{n}</button>)}</div>
              <div className="flex items-center gap-1"><span className="text-[11px] text-white/50 mr-1">Hooks each</span>{[1, 2, 3, 4, 5].map((n) => <button key={n} type="button" className={SEG(Number(brief.hooks) === n)} onClick={() => setB({ hooks: n })}>{n}</button>)}</div>
              <select className={`${FIELD} w-auto`} value={brief.tone} onChange={(e) => setB({ tone: e.target.value })}>
                {TONES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
            </div>
            <input className={INPUT} value={brief.notes} maxLength={UGC_LIMITS.text} placeholder="Anything else for the writer (words to avoid, angle ideas)" onChange={(e) => setB({ notes: e.target.value })} />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={BTN} disabled={Boolean(busy) || briefProblems.length > 0 || !writer?.available} onClick={writeScripts}>
                {busy === "scripts" ? "Writing…" : scripts.length ? "Write new scripts" : "Write scripts"}
              </button>
              <span className="text-[11px] text-white/40">{writer && !writer.available ? writer.reason : briefProblems[0] || `About ${targetWords(normBrief.length)} spoken words per ad. Claude; about a cent.`}</span>
            </div>
          </section>

          {/* Creator */}
          <aside className={CARD}>
            <span className={LABEL}>2 · Creator</span>
            <div className="flex gap-3">
              <div className="w-24 shrink-0 aspect-[9/16] rounded-lg overflow-hidden border border-white/10 bg-black/40 flex items-center justify-center">
                {creator.imageUrl ? <img src={creator.imageUrl} alt="Creator" className="w-full h-full object-cover" /> : <span className="text-[10px] text-white/30 px-2 text-center">A clear, front-facing photo</span>}
              </div>
              <div className="flex flex-col gap-1.5 min-w-0">
                <button type="button" className={CHIP} disabled={Boolean(busy)} onClick={() => pickFile("creator")}>Upload photo</button>
                <button type="button" className={CHIP} disabled={Boolean(busy)} onClick={() => openPicker("creator")}>From Library</button>
                {creator.baseImageUrl && <button type="button" className={CHIP} onClick={() => setCreator((c) => ({ ...c, imageUrl: c.baseImageUrl, baseImageUrl: "" }))}>Back to the original</button>}
                <p className="text-[10px] text-white/35">AI-generated people only, or someone who has agreed in writing.</p>
              </div>
            </div>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-white/50">Voice (HeyGen stock voices)</span>
              <select className={INPUT} value={creator.voice} onChange={(e) => setCreator((c) => ({ ...c, voice: e.target.value }))}>
                {ugcVoices().map((v) => <option key={v} value={v}>{v.replace(/\.mp4$/, "").trim()}</option>)}
              </select>
            </label>
            <div className="flex items-center gap-1"><span className="text-[11px] text-white/50 mr-1">Delivery</span>{TALKING_STYLES.map((s) => <button key={s} type="button" className={SEG(creator.style === s)} onClick={() => setCreator((c) => ({ ...c, style: s }))}>{s}</button>)}</div>
            <div className="border-t border-white/[0.06] pt-3 flex flex-col gap-2">
              <span className="text-[11px] text-white/50">Product in hand (optional)</span>
              <div className="flex gap-2 items-center">
                <div className="w-14 h-14 shrink-0 rounded-lg overflow-hidden border border-white/10 bg-black/40 flex items-center justify-center">
                  {productImage ? <img src={productImage} alt="Product" className="w-full h-full object-cover" /> : <span className="text-[9px] text-white/30">Product</span>}
                </div>
                <div className="flex flex-wrap gap-1">
                  <button type="button" className={CHIP} disabled={Boolean(busy)} onClick={() => pickFile("product")}>Upload</button>
                  <button type="button" className={CHIP} disabled={Boolean(busy)} onClick={() => openPicker("product")}>Library</button>
                  <button type="button" className={CHIP} disabled={Boolean(busy) || !productImage || !creator.imageUrl} onClick={holdProduct}>{busy === "hold" ? "Editing…" : `Hold it · ${usd(holdCost)}`}</button>
                </div>
              </div>
            </div>
            {busy === "upload" && <p className="text-[11px] text-white/40">Uploading…</p>}
          </aside>
        </div>

        {picker && (
          <div className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 flex gap-2 overflow-x-auto custom-scrollbar">
            {pickerItems.length === 0 && <p className="text-[11px] text-white/35 py-4">Nothing in the Library yet.</p>}
            {pickerItems.map((item) => (
              <button key={item.id} type="button" onClick={() => usePicked(item)} className="shrink-0 w-28 rounded-lg border border-white/10 bg-black/40 text-left overflow-hidden hover:border-primary/40">
                {picker === "music"
                  ? <div className="h-16 flex items-center justify-center text-xl text-white/30">♪</div>
                  : <img src={item.url} alt="" className="w-full h-36 object-cover" loading="lazy" />}
                <span className="block px-2 py-1 text-[10px] text-white/60 truncate" title={item.prompt || item.model}>{item.title || item.prompt || item.model}</span>
              </button>
            ))}
          </div>
        )}

        {/* Scripts */}
        {(scripts.length > 0 || notes) && (
          <section className="flex flex-col gap-3">
            <span className={LABEL}>3 · Scripts: tick the hooks to make</span>
            {notes && <p className="text-[11px] rounded-lg px-3 py-2 border border-amber-500/20 bg-amber-500/10 text-amber-200">{notes}</p>}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
              {scripts.map((s) => {
                const issues = scriptIssues(s, normBrief);
                const body = bodyText(s);
                return (
                  <div key={s.id} className={CARD}>
                    <div className="flex items-center justify-between gap-2">
                      <input className={`${INPUT} font-semibold`} value={s.angle} onChange={(e) => editScript(s.id, (x) => ({ ...x, angle: e.target.value }))} />
                      <button type="button" className={CHIP} onClick={() => setScripts((prev) => prev.filter((x) => x.id !== s.id))}>Remove</button>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] text-white/50">Hooks</span>
                      {s.hooks.map((h, i) => (
                        <div key={i} className="flex items-start gap-2">
                          <input type="checkbox" className="mt-2 accent-[#22d3ee]" checked={(picks[s.id] || []).includes(i)} onChange={() => togglePick(s.id, i)} aria-label={`Make hook ${i + 1}`} />
                          <textarea className={`${INPUT} min-h-[36px]`} rows={1} value={h} maxLength={UGC_LIMITS.beatText} onChange={(e) => editScript(s.id, (x) => { x.hooks[i] = e.target.value; return x; })} />
                          <span className="text-[10px] text-white/35 mt-2 w-12 shrink-0 text-right" title="Words; ✓ when this hook's clip is made">{clipStatus(clipKey(h.trim(), creator)) === "done" ? "✓ " : ""}{wordCount(h)}w</span>
                        </div>
                      ))}
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className="text-[11px] text-white/50">Body · {wordCount(body)} words</span>
                      {s.beats.map((b, i) => (
                        <div key={i} className="flex items-start gap-2">
                          <select className={`${FIELD} w-24 shrink-0`} value={b.beat} onChange={(e) => editScript(s.id, (x) => { x.beats[i].beat = e.target.value; return x; })}>
                            {BEATS.map((beat) => <option key={beat} value={beat}>{beat}</option>)}
                          </select>
                          <textarea className={`${INPUT} min-h-[52px]`} value={b.text} maxLength={UGC_LIMITS.beatText} onChange={(e) => editScript(s.id, (x) => { x.beats[i].text = e.target.value; return x; })} />
                        </div>
                      ))}
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input className={INPUT} value={s.cta.text} maxLength={UGC_LIMITS.ctaText} placeholder="End card" onChange={(e) => editScript(s.id, (x) => ({ ...x, cta: { ...x.cta, text: e.target.value } }))} />
                      <input className={INPUT} value={s.cta.subtext} maxLength={UGC_LIMITS.ctaText} placeholder="End card line 2" onChange={(e) => editScript(s.id, (x) => ({ ...x, cta: { ...x.cta, subtext: e.target.value } }))} />
                    </div>
                    <p className="text-[10px] text-white/35">About {Math.round(adSeconds(s, (picks[s.id] || [0])[0] || 0))} s with the end card.</p>
                    {issues.length > 0 && (
                      <ul className="flex flex-col gap-1">
                        {issues.map((x, i) => (
                          <li key={i} className={`text-[11px] rounded px-2 py-1 border ${x.level === "block" ? "text-red-200 bg-red-500/10 border-red-500/20" : "text-amber-200 bg-amber-500/10 border-amber-500/20"}`}>
                            <b className="capitalize">{x.where}</b>: {x.message}{x.level === "block" ? " Edit it before making this script." : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Make */}
        {scripts.length > 0 && (
          <section className={CARD}>
            <span className={LABEL}>4 · Make the ads</span>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-[12px] text-white/70">
                <input type="checkbox" className="accent-[#22d3ee]" checked={aiLabel} onChange={(e) => setAiLabel(e.target.checked)} />
                “AI-generated” label in the corner
              </label>
              <div className="flex items-center gap-2 text-[12px] text-white/70">
                <span>Music:</span>
                <span className="text-white/50 truncate max-w-[160px]">{music?.name || "none"}</span>
                <button type="button" className={CHIP} onClick={() => openPicker("music")}>Pick</button>
                {music && <button type="button" className={CHIP} onClick={() => setMusic(null)}>Clear</button>}
              </div>
            </div>
            {!aiLabel && <p className="text-[11px] text-amber-200">Meta and TikTok expect realistic AI people to be labelled; turn the label off only if the platform's own AI label will be set.</p>}
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className={BTN} disabled={!canMake} onClick={makeAds}>
                {busy === "make" ? "Making the ads…" : plan.variants.length && !pending.length ? "All ticked ads are made" : `Make ${pending.length} ad${pending.length === 1 ? "" : "s"} · ${todo.length ? usd(cost) : "no new clips"}`}
              </button>
              <span className="text-[11px] text-white/40">
                {!creator.imageUrl ? "Add a creator photo first." : blocked.length ? `Fix the red lines in “${blocked[0].angle}” first.` : `${todo.length} new clip${todo.length === 1 ? "" : "s"} (HeyGen, $0.10 a second), ${plan.clips.length - todo.length} reused; captions about a cent per ad.`}
              </span>
            </div>
            {Object.keys(clips).length > 0 && plan.clips.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {plan.clips.map((c) => {
                  const st = clips[c.key]?.status || "new";
                  const colour = st === "done" ? "text-emerald-300 border-emerald-500/30" : st === "failed" ? "text-red-300 border-red-500/30" : st === "running" ? "text-primary border-primary/30" : "text-white/40 border-white/10";
                  return <span key={c.key} title={clips[c.key]?.error || c.text} className={`px-2 py-0.5 rounded border text-[10px] ${colour}`}>{c.role} · {st === "running" ? "making…" : st}</span>;
                })}
              </div>
            )}
          </section>
        )}

        {/* Results */}
        {variants.length > 0 && (
          <section className="flex flex-col gap-3">
            <span className={LABEL}>5 · Ads{done.length ? ` · ${done.length} ready` : ""}</span>
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
              {variants.map((v) => (
                <div key={v.id} className="rounded-2xl overflow-hidden border border-white/10 bg-[#0a0a0a] flex flex-col">
                  <div className="aspect-[9/16] bg-black/50 flex items-center justify-center">
                    {v.url
                      ? <video src={v.url} controls playsInline className="w-full h-full object-cover" />
                      : <span className="text-[11px] text-white/40 px-3 text-center">{v.status === "failed" ? v.error : v.status === "assembling" ? "Cutting the ad…" : v.status === "waiting" ? "Making the clips…" : "Not made yet"}</span>}
                  </div>
                  <div className="p-3 flex flex-col gap-2">
                    <span className="text-[11px] text-white/80 line-clamp-2" title={v.hook}>“{v.hook}”</span>
                    <span className="text-[10px] text-white/40">{v.angle} · hook {v.hookIndex + 1}{v.seconds ? ` · ${v.seconds.toFixed(1)} s` : ""}</span>
                    {v.warnings?.map((w, i) => <span key={i} className="text-[10px] text-amber-200">{w}</span>)}
                    <div className="flex flex-wrap gap-1">
                      {v.url && <a href={v.url} target="_blank" rel="noreferrer" className={CHIP}>Open</a>}
                      {v.url && <button type="button" className={CHIP} title="Open in Assemble to add parts or change the music" onClick={() => sendToStudio("assemble", { segments: [{ type: "clip", url: v.url, name: `UGC · ${v.angle}` }], from: "UGC Ads" })}>Assemble</button>}
                      {v.status === "failed" && !busy && <button type="button" className={CHIP} onClick={() => assembleOne(v)}>Retry cut</button>}
                      <button type="button" className={`${CHIP} ml-auto`} onClick={() => setVariants((prev) => prev.filter((x) => x.id !== v.id))}>Remove</button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
        <p className="text-[10px] text-white/30">The creator is AI and never says they used the product; claims come only from the brief. Talking heads by HeyGen Avatar IV.</p>
      </div>
    </div>
  );
}
