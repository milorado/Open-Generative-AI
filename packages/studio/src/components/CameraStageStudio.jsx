"use client";

// Camera Stage: put a 3D-Studio model (GLB) on a grey stage, frame it like a
// real camera (orbit, height, distance, lens, aim, roll, a pose for animated
// models), snapshot it, and turn the snapshot into a photoreal first frame
// (../cameraStage.js). "Keep the look" sends the lit snapshot to an image edit;
// "Depth only" sends an exact depth map rendered from the model to a depth
// ControlNet. A frame goes on to the Video Studio as the first frame, or to
// Assemble as a still. The stage itself is three.js in the browser and costs
// nothing; only making a frame is paid.

import { useEffect, useMemo, useRef, useState } from "react";
import { uploadFile, generateI2I, generateStageFrame } from "../muapi.js";
import { listLibrary } from "../library/client.js";
import { useHandoff, sendToStudio } from "../handoff.js";
import { useLeaveGuard, newIdempotencyKey } from "../runGuard.js";
import { costRange, formatCostRange } from "../pricing.js";
import { gatewayModels } from "../models.js";
import { isViewableModel } from "../threeD.js";
import {
  ASPECTS, DEFAULT_ASPECT, aspectInfo, LENSES, LIMITS, DEFAULT_SHOT, SHOT_PRESETS,
  normalizeShot, verticalFov, cameraPose, depthRange, describeShot,
  FRAME_MODES, DEFAULT_FRAME_MODE, LOOK_MODELS, DEFAULT_LOOK_MODEL, DEPTH_MODEL,
  lookPrompt, depthPrompt, motionPrompt,
} from "../cameraStage.js";

const PERSIST_KEY = "hg_camera_stage_v1";
const MAX_FRAMES = 24;
const CHIP = "px-2 py-0.5 bg-white/5 hover:bg-primary/20 hover:text-primary rounded text-[10px] font-medium text-white/70 border border-white/10 disabled:opacity-50";
const INPUT = "w-full rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-1.5 text-[12px] text-white placeholder:text-white/25 focus:outline-none focus:border-primary/50";
const LABEL = "text-[10px] font-bold uppercase tracking-wider text-white/40";
const SEG = (on) => `px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${on ? "bg-primary/20 text-primary border-primary/30" : "border-white/10 text-white/60 hover:text-white"}`;
const STAGE_BG = 0x8c8c8c;
const DEG = Math.PI / 180;

// Inverse view depth (depthShade in ../cameraStage.js), white near / black far,
// skinned and morphed meshes included. No colour-space or tone-mapping chunks:
// the values reach the PNG as computed.
const DEPTH_VERTEX = `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
varying float vDepth;
void main() {
  #include <skinbase_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vDepth = -mvPosition.z;
}`;
const DEPTH_FRAGMENT = `
uniform float uNear;
uniform float uFar;
varying float vDepth;
void main() {
  float t = clamp((1.0 / max(vDepth, 1e-6) - 1.0 / uFar) / (1.0 / uNear - 1.0 / uFar), 0.0, 1.0);
  gl_FragColor = vec4(vec3(t), 1.0);
}`;

const toBlob = (canvas) => new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Snapshot failed"))), "image/png"));

// The three.js stage: loads the model, applies the shot, renders on demand.
function useStage(canvasRef, modelUrl, shot, aspect, pose, turn) {
  const stage = useRef(null);
  const [status, setStatus] = useState({ state: "empty" });
  const [clips, setClips] = useState([]);

  // Renderer, scene, lights and floor: once.
  useEffect(() => {
    let disposed = false;
    (async () => {
      const THREE = await import("three");
      if (disposed || !canvasRef.current) return;
      const renderer = new THREE.WebGLRenderer({ canvas: canvasRef.current, antialias: true, preserveDrawingBuffer: true });
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.shadowMap.enabled = true;
      // three r186 removed PCFSoftShadowMap (it fell back to PCF with a warning).
      renderer.shadowMap.type = THREE.PCFShadowMap;
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(STAGE_BG);
      scene.add(new THREE.HemisphereLight(0xffffff, 0x5a5a5a, 1.4));
      const sun = new THREE.DirectionalLight(0xffffff, 2.4);
      sun.position.set(2.5, 4, 3);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      Object.assign(sun.shadow.camera, { left: -3, right: 3, top: 3, bottom: -3, near: 0.1, far: 15 });
      scene.add(sun);
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshStandardMaterial({ color: 0xa8a8a8, roughness: 1 }));
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);
      const grid = new THREE.GridHelper(60, 120, 0x6f6f6f, 0x7d7d7d);
      grid.position.y = 0.001;
      scene.add(grid);
      const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.01, 200);
      const depthMaterial = new THREE.ShaderMaterial({ vertexShader: DEPTH_VERTEX, fragmentShader: DEPTH_FRAGMENT, uniforms: { uNear: { value: 0.1 }, uFar: { value: 10 } } });
      stage.current = { THREE, renderer, scene, camera, grid, depthMaterial, model: null, mixer: null, actions: [] };
      setStatus((s) => (s.state === "empty" ? s : { ...s }));
    })().catch((e) => setStatus({ state: "error", error: `3D view failed: ${e.message}` }));
    return () => {
      disposed = true;
      stage.current?.renderer.dispose();
      stage.current = null;
    };
  }, [canvasRef]);

  // The model: load, scale to height 1, stand it on the floor, centre it.
  useEffect(() => {
    if (!modelUrl) return;
    let cancelled = false;
    setStatus({ state: "loading" });
    setClips([]);
    (async () => {
      while (!stage.current && !cancelled) await new Promise((r) => setTimeout(r, 50));
      if (cancelled) return;
      const s = stage.current;
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const gltf = await new GLTFLoader().loadAsync(modelUrl);
      if (cancelled) return;
      if (s.model) s.scene.remove(s.model);
      const root = new s.THREE.Group();
      root.add(gltf.scene);
      gltf.scene.traverse((o) => {
        if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; o.frustumCulled = false; }
      });
      const box = new s.THREE.Box3().setFromObject(gltf.scene, true);
      const size = box.getSize(new s.THREE.Vector3());
      const scale = 1 / Math.max(size.y, 1e-6);
      gltf.scene.scale.setScalar(scale);
      gltf.scene.position.set(-((box.min.x + box.max.x) / 2) * scale, -box.min.y * scale, -((box.min.z + box.max.z) / 2) * scale);
      s.scene.add(root);
      s.model = root;
      s.mixer = gltf.animations.length ? new s.THREE.AnimationMixer(gltf.scene) : null;
      s.actions = gltf.animations.map((clip) => s.mixer.clipAction(clip));
      setClips(gltf.animations.map((clip, i) => ({ index: i, name: clip.name || `Clip ${i + 1}`, duration: clip.duration })));
      setStatus({ state: "ready", width: size.x * scale, depth: size.z * scale });
    })().catch((e) => { if (!cancelled) setStatus({ state: "error", error: `Could not load the model: ${e.message}` }); });
    return () => { cancelled = true; };
  }, [modelUrl]);

  // Pose: one clip, paused at a time.
  const applyPose = () => {
    const s = stage.current;
    if (!s?.mixer) return;
    s.actions.forEach((a, i) => {
      if (i === pose.clip) {
        a.play();
        a.paused = true;
        a.time = Math.min(pose.time, s.actions[i].getClip().duration);
        a.enabled = true;
      } else a.stop();
    });
    s.mixer.update(0);
  };

  // Camera from the shot, then a render at the canvas's own size.
  const render = () => {
    const s = stage.current;
    const canvas = canvasRef.current;
    if (!s || !canvas || s.capturing) return;
    if (s.model) s.model.rotation.y = turn * DEG;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    s.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    s.renderer.setSize(width, height, false);
    placeCamera(s, aspectInfo(aspect).width / aspectInfo(aspect).height);
    applyPose();
    s.renderer.render(s.scene, s.camera);
  };

  const placeCamera = (s, ratio) => {
    const { position, target, roll } = cameraPose(shot);
    s.camera.aspect = ratio;
    s.camera.fov = verticalFov(shot.lens, ratio);
    s.camera.position.set(...position);
    s.camera.up.set(0, 1, 0);
    s.camera.lookAt(...target);
    s.camera.rotateZ(-roll * DEG);
    s.camera.updateProjectionMatrix();
  };

  useEffect(() => { render(); });
  useEffect(() => {
    const onResize = () => render();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  });

  /** The lit snapshot and the depth map at the output size, as PNG blobs. */
  const snapshot = async () => {
    const s = stage.current;
    if (!s?.model) throw new Error("Load a model first");
    if (s.capturing) throw new Error("A snapshot is already being taken");
    // React re-renders while toBlob is pending; the lock keeps render() from
    // resizing the canvas back to the screen in the middle of a capture.
    s.capturing = true;
    const { width, height } = aspectInfo(aspect);
    s.model.rotation.y = turn * DEG;
    s.renderer.setPixelRatio(1);
    s.renderer.setSize(width, height, false);
    placeCamera(s, width / height);
    applyPose();
    s.grid.visible = false;
    try {
      s.renderer.render(s.scene, s.camera);
      const beauty = await toBlob(s.renderer.domElement);
      const box = new s.THREE.Box3().setFromObject(s.model, true);
      const { near, far } = depthRange(s.camera.position.toArray(), [box.min.toArray(), box.max.toArray()]);
      s.depthMaterial.uniforms.uNear.value = near;
      s.depthMaterial.uniforms.uFar.value = far;
      const background = s.scene.background;
      s.scene.background = new s.THREE.Color(0x000000);
      s.scene.overrideMaterial = s.depthMaterial;
      s.renderer.shadowMap.autoUpdate = false;
      s.renderer.render(s.scene, s.camera);
      const depth = await toBlob(s.renderer.domElement);
      s.scene.overrideMaterial = null;
      s.scene.background = background;
      s.renderer.shadowMap.autoUpdate = true;
      return { beauty, depth, width, height };
    } finally {
      s.grid.visible = true;
      s.scene.overrideMaterial = null;
      s.renderer.shadowMap.autoUpdate = true;
      s.capturing = false;
      render();
    }
  };

  return { status, clips, snapshot };
}

export default function CameraStageStudio({ apiKey, onGenerationComplete, onGenerationError }) {
  const canvasRef = useRef(null);
  const [model, setModel] = useState(null); // { url, name, turn } (turn: degrees, so the model's front faces orbit 0)
  const [shot, setShot] = useState(DEFAULT_SHOT);
  const [aspect, setAspect] = useState(DEFAULT_ASPECT);
  const [pose, setPose] = useState({ clip: 0, time: 0 });
  const [mode, setMode] = useState(DEFAULT_FRAME_MODE);
  const [lookModel, setLookModel] = useState(DEFAULT_LOOK_MODEL);
  const [scene, setScene] = useState("");
  const [subject, setSubject] = useState("");
  const [depthStrength, setDepthStrength] = useState(0.75);
  const [frames, setFrames] = useState([]);
  const [busy, setBusy] = useState(null); // "snapshot" | "frame"
  const [error, setError] = useState(null);
  const [library, setLibrary] = useState([]);
  const [showLibrary, setShowLibrary] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [compare, setCompare] = useState(null); // frame id showing its snapshot
  const fileRef = useRef(null);
  const drag = useRef(null);

  const { status, clips, snapshot } = useStage(canvasRef, model?.url, shot, aspect, pose, model?.turn || 0);
  useLeaveGuard(busy === "frame");

  // ── Persistence ────────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      const data = JSON.parse(localStorage.getItem(PERSIST_KEY) || "null");
      if (data) {
        if (data.model?.url) setModel(data.model);
        if (data.shot) setShot(normalizeShot(data.shot));
        if (data.aspect) setAspect(aspectInfo(data.aspect).id);
        if (data.mode) setMode(data.mode);
        if (LOOK_MODELS.includes(data.lookModel)) setLookModel(data.lookModel);
        if (typeof data.scene === "string") setScene(data.scene);
        if (typeof data.subject === "string") setSubject(data.subject);
        if (Array.isArray(data.frames)) setFrames(data.frames);
      }
    } catch { /* corrupt or blocked storage */ }
    setLoaded(true);
  }, []);
  useEffect(() => {
    if (!loaded) return;
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify({ model, shot, aspect, mode, lookModel, scene, subject, frames }));
    } catch { /* storage full or blocked */ }
  }, [loaded, model, shot, aspect, mode, lookModel, scene, subject, frames]);

  // ── Model sources: the 3D Studio, the Library, an upload ───────────────────
  useHandoff("camera-stage", (payload) => {
    if (payload.modelUrl) {
      setModel({ url: payload.modelUrl, name: payload.name || "3D model" });
      if (payload.subject) setSubject(payload.subject);
      setPose({ clip: 0, time: 0 });
    }
  });
  useEffect(() => {
    if (!showLibrary) return;
    listLibrary({ kind: "model", limit: 40 })
      .then((data) => setLibrary((data.items || []).filter((i) => isViewableModel(i.url))))
      .catch((e) => setError(e.message));
  }, [showLibrary]);
  const upload = async (file) => {
    if (!/\.(glb|gltf)$/i.test(file.name)) return setError("Upload a .glb file.");
    setUploading(1);
    try {
      const url = await uploadFile(apiKey, file, (pct) => setUploading(Math.max(1, pct)));
      setModel({ url: `${url}#.glb`, name: file.name });
    } catch (e) {
      setError(`Upload failed: ${e.message}`);
    } finally {
      setUploading(0);
    }
  };

  // ── Direct manipulation: drag to orbit / raise, wheel to dolly ─────────────
  const set = (patch) => setShot((s) => normalizeShot({ ...s, ...patch }));
  const onPointerDown = (e) => {
    drag.current = { x: e.clientX, y: e.clientY, shot };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    const dy = e.clientY - drag.current.y;
    const base = drag.current.shot;
    setShot(normalizeShot({ ...base, azimuth: base.azimuth - dx * 0.4, height: base.height + dy * 0.008 * Math.max(1, base.distance / 2) }));
  };
  const onPointerUp = () => { drag.current = null; };
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      setShot((s) => normalizeShot({ ...s, distance: s.distance * (e.deltaY > 0 ? 1.08 : 1 / 1.08) }));
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  // ── Frames ─────────────────────────────────────────────────────────────────
  const frameModel = mode === "depth" ? DEPTH_MODEL : lookModel;
  const frameParams = mode === "depth" ? { aspect_ratio: aspect } : { aspect_ratio: aspect, resolution: "1k" };
  const price = formatCostRange(costRange(frameModel, frameParams, { inputImages: 1 }));
  const prompt = mode === "depth" ? depthPrompt(shot, { subject, scene }) : lookPrompt(shot, scene);

  const makeFrame = async () => {
    setBusy("frame");
    setError(null);
    try {
      const shotNow = normalizeShot(shot);
      const snap = await snapshot();
      const stamp = Date.now();
      const source = mode === "depth" ? snap.depth : snap.beauty;
      const sourceUrl = await uploadFile(apiKey, new File([source], `stage-${mode}-${stamp}.png`, { type: "image/png" }));
      const request = { prompt, aspect_ratio: aspect, idempotencyKey: newIdempotencyKey() };
      const result = mode === "depth"
        ? await generateStageFrame(apiKey, { ...request, image_url: sourceUrl, control_scale: depthStrength })
        : await generateI2I(apiKey, { ...request, model: lookModel, images_list: [sourceUrl], resolution: "1k" });
      const url = result?.outputs?.[0] || result?.url;
      if (!url) throw new Error("The model returned no image");
      setFrames((prev) => [{
        id: `f${stamp}`, url, sourceUrl, mode, model: frameModel, shot: shotNow, aspect, prompt,
        modelName: model?.name, at: new Date().toISOString(),
      }, ...prev].slice(0, MAX_FRAMES));
      onGenerationComplete?.({ url, type: "image", model: gatewayModels[frameModel]?.name || frameModel, prompt });
    } catch (e) {
      setError(e.message);
      onGenerationError?.(`Camera Stage frame failed: ${e.message?.slice(0, 120)}`);
    } finally {
      setBusy(null);
    }
  };

  // A free look at what will be sent (both renders), without making a frame.
  const [preview, setPreview] = useState(null);
  useEffect(() => () => { if (preview) { URL.revokeObjectURL(preview.beauty); URL.revokeObjectURL(preview.depth); } }, [preview]);
  const takeSnapshot = async () => {
    setBusy("snapshot");
    setError(null);
    try {
      const snap = await snapshot();
      setPreview({ beauty: URL.createObjectURL(snap.beauty), depth: URL.createObjectURL(snap.depth) });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const ratio = useMemo(() => aspectInfo(aspect), [aspect]);
  const clip = clips[pose.clip];

  return (
    <div className="w-full h-full overflow-y-auto overflow-x-hidden bg-[#030303] text-white custom-scrollbar">
      <input ref={fileRef} type="file" accept=".glb,.gltf,model/gltf-binary" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
      <div className="max-w-7xl mx-auto px-4 py-4 sm:py-6 flex flex-col gap-4 pb-24">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-bold">Camera Stage</h2>
            <p className="text-xs text-white/40">Frame a 3D model like a real camera, then turn the shot into a photoreal first frame for video. The stage is free; a frame costs {price}.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={CHIP} onClick={() => setShowLibrary((v) => !v)}>{showLibrary ? "Hide models" : "Pick a model"}</button>
            <button type="button" className={CHIP} disabled={uploading > 0} onClick={() => fileRef.current?.click()}>{uploading ? `Uploading ${uploading}%` : "Upload GLB"}</button>
          </div>
        </header>

        {error && (
          <div className="text-[11px] rounded-lg px-3 py-2 border flex justify-between gap-2 text-red-300 bg-red-500/10 border-red-500/20">
            <span className="break-words min-w-0">{error}</span>
            <button type="button" className="text-white/40 hover:text-white shrink-0" onClick={() => setError(null)} aria-label="Dismiss">✕</button>
          </div>
        )}

        {showLibrary && (
          <div className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 flex gap-2 overflow-x-auto custom-scrollbar">
            {library.length === 0 && <p className="text-[11px] text-white/35 py-4">No GLB models in the Library yet. Make one in the 3D Studio.</p>}
            {library.map((item) => (
              <button key={item.id} type="button" onClick={() => { setModel({ url: item.url, name: item.title || item.prompt?.slice(0, 40) || item.model }); setSubject(item.prompt?.slice(0, 120) || ""); setPose({ clip: 0, time: 0 }); setShowLibrary(false); }} className="shrink-0 w-36 rounded-lg border border-white/10 bg-black/40 text-left overflow-hidden hover:border-primary/40">
                <div className="h-20 flex items-center justify-center text-2xl text-white/25">⬢</div>
                <span className="block px-2 py-1 text-[10px] text-white/60 truncate" title={item.prompt || item.model}>{item.title || item.prompt || item.model}</span>
              </button>
            ))}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-4 items-start">
          {/* Viewport */}
          <section className="flex flex-col gap-2 min-w-0">
            <div className="relative w-full rounded-2xl overflow-hidden border border-white/10 bg-[#8c8c8c]" style={{ aspectRatio: `${ratio.width} / ${ratio.height}`, maxHeight: "70vh" }}>
              <canvas
                ref={canvasRef}
                className="absolute inset-0 w-full h-full touch-none cursor-grab active:cursor-grabbing"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              />
              {/* Thirds, as on a camera monitor */}
              <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                {Array.from({ length: 9 }).map((_, i) => <div key={i} className="border border-white/10" />)}
              </div>
              {status.state !== "ready" && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/50 text-[12px] text-white/70 px-6 text-center">
                  {status.state === "loading" ? "Loading the model…" : status.state === "error" ? status.error : "Pick a model from the Library, upload a GLB, or use “Set up a shot” in the 3D Studio."}
                </div>
              )}
              <span className="absolute left-2 top-2 px-1.5 py-0.5 rounded bg-black/50 text-[10px] text-white/70">{Math.round(shot.lens)} mm · {aspect}</span>
            </div>
            <p className="text-[11px] text-white/40">Drag to orbit and raise the camera; scroll to dolly. {describeShot(shot).replace(/^./, (c) => c.toUpperCase())}.</p>
            {preview && (
              <div className="grid grid-cols-2 gap-2">
                <figure className="rounded-lg overflow-hidden border border-white/10"><img src={preview.beauty} alt="Snapshot" className="w-full" /><figcaption className="px-2 py-1 text-[10px] text-white/50">Snapshot (sent by “Keep the look”)</figcaption></figure>
                <figure className="rounded-lg overflow-hidden border border-white/10"><img src={preview.depth} alt="Depth map" className="w-full" /><figcaption className="px-2 py-1 text-[10px] text-white/50">Depth map (sent by “Depth only”)</figcaption></figure>
              </div>
            )}
          </section>

          {/* Controls */}
          <aside className="rounded-2xl border border-white/10 bg-[#0a0a0a] p-3 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span className="text-[12px] text-white/80 truncate" title={model?.name}>{model?.name || "No model"}</span>
              <div className="flex gap-1 shrink-0">
                <button type="button" className={CHIP} disabled={!model} title="Generated models don't agree on which way is front: turn this one until orbit 0 shows its face" onClick={() => setModel((m) => ({ ...m, turn: ((m.turn || 0) + 90) % 360 }))}>Turn model 90°</button>
                <button type="button" className={CHIP} onClick={() => setShot(DEFAULT_SHOT)}>Reset</button>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={LABEL}>Shot</span>
              <div className="flex flex-wrap gap-1">
                {SHOT_PRESETS.map((p) => <button key={p.id} type="button" className={CHIP} onClick={() => set({ roll: 0, ...p.shot })}>{p.label}</button>)}
              </div>
            </div>
            <Slider label="Orbit" value={shot.azimuth} min={LIMITS.azimuth.min} max={LIMITS.azimuth.max} step={1} unit="°" onChange={(v) => set({ azimuth: v })} />
            <Slider label="Camera height" value={shot.height} min={LIMITS.height.min} max={LIMITS.height.max} step={0.01} unit="× subject" onChange={(v) => set({ height: v })} />
            <Slider label="Distance" value={shot.distance} min={LIMITS.distance.min} max={LIMITS.distance.max} step={0.05} unit="× subject" onChange={(v) => set({ distance: v })} />
            <Slider label="Aim" value={shot.aim} min={LIMITS.aim.min} max={LIMITS.aim.max} step={0.01} unit="feet → head" onChange={(v) => set({ aim: v })} />
            <Slider label="Roll" value={shot.roll} min={LIMITS.roll.min} max={LIMITS.roll.max} step={1} unit="°" onChange={(v) => set({ roll: v })} />
            <div className="flex flex-col gap-1.5">
              <span className={LABEL}>Lens</span>
              <div className="flex flex-wrap gap-1">
                {LENSES.map((mm) => <button key={mm} type="button" className={SEG(Math.round(shot.lens) === mm)} onClick={() => set({ lens: mm })}>{mm}</button>)}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={LABEL}>Frame</span>
              <div className="flex flex-wrap gap-1">
                {ASPECTS.map((a) => <button key={a.id} type="button" className={SEG(aspect === a.id)} onClick={() => setAspect(a.id)}>{a.id}</button>)}
              </div>
            </div>
            {clips.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className={LABEL}>Pose</span>
                {clips.length > 1 && (
                  <select className={INPUT} value={pose.clip} onChange={(e) => setPose({ clip: Number(e.target.value), time: 0 })}>
                    {clips.map((c) => <option key={c.index} value={c.index}>{c.name}</option>)}
                  </select>
                )}
                <Slider label={clip?.name || "Animation"} value={pose.time} min={0} max={clip?.duration || 1} step={0.01} unit="s" onChange={(v) => setPose((p) => ({ ...p, time: v }))} />
              </div>
            )}

            <div className="border-t border-white/[0.06] pt-3 flex flex-col gap-2">
              <span className={LABEL}>Photoreal frame</span>
              <div className="flex flex-wrap gap-1">
                {FRAME_MODES.map((m) => <button key={m.id} type="button" title={m.hint} className={SEG(mode === m.id)} onClick={() => setMode(m.id)}>{m.label}</button>)}
              </div>
              <p className="text-[10px] text-white/35">{FRAME_MODES.find((m) => m.id === mode)?.hint}</p>
              {mode === "look" ? (
                <select className={INPUT} value={lookModel} onChange={(e) => setLookModel(e.target.value)}>
                  {LOOK_MODELS.map((id) => <option key={id} value={id}>{gatewayModels[id]?.name || id}</option>)}
                </select>
              ) : (
                <>
                  <input className={INPUT} value={subject} maxLength={200} placeholder="What the shape is (e.g. a firefighter in full gear)" onChange={(e) => setSubject(e.target.value)} />
                  <Slider label="Depth strength" value={depthStrength} min={0.3} max={1} step={0.05} onChange={setDepthStrength} />
                </>
              )}
              <textarea className={`${INPUT} min-h-[60px]`} value={scene} maxLength={400} placeholder="Setting and light (e.g. a rainy street at night, neon reflections)" onChange={(e) => setScene(e.target.value)} />
              <details className="text-[10px] text-white/35">
                <summary className="cursor-pointer hover:text-white/60">Prompt that will be sent</summary>
                <p className="mt-1 whitespace-pre-wrap break-words">{prompt}</p>
              </details>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="px-3 py-2 rounded-lg text-[12px] font-semibold border border-white/10 text-white/80 hover:bg-white/5 disabled:opacity-40" disabled={status.state !== "ready" || Boolean(busy)} onClick={takeSnapshot}>
                  {busy === "snapshot" ? "…" : "Snapshot · free"}
                </button>
                <button type="button" className="flex-1 px-3 py-2 rounded-lg text-[12px] font-bold text-black bg-[#22d3ee] hover:brightness-110 disabled:opacity-40" disabled={status.state !== "ready" || Boolean(busy) || (mode === "depth" && !subject.trim() && !scene.trim())} onClick={makeFrame}>
                  {busy === "frame" ? "Making the frame…" : `Make frame · ${price}`}
                </button>
              </div>
            </div>
          </aside>
        </div>

        {frames.length > 0 && (
          <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {frames.map((f) => (
              <div key={f.id} className="rounded-2xl overflow-hidden border border-white/10 bg-[#0a0a0a] flex flex-col">
                <img src={compare === f.id ? f.sourceUrl : f.url} alt="" className="w-full bg-black/40" style={{ aspectRatio: aspectInfo(f.aspect).width / aspectInfo(f.aspect).height, objectFit: "cover" }} />
                <div className="p-3 flex flex-col gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2 py-0.5 rounded bg-primary/10 border border-primary/20 text-[10px] font-semibold text-primary">{f.mode === "depth" ? "Depth" : "Look"}</span>
                    <span className="text-[11px] text-white/55 truncate" title={describeShot(f.shot)}>{describeShot(f.shot)}</span>
                  </div>
                  <div className="flex items-center flex-wrap gap-1">
                    <button type="button" className={CHIP} onMouseDown={() => setCompare(f.id)} onMouseUp={() => setCompare(null)} onMouseLeave={() => setCompare(null)} title="Hold to see what was sent">Hold: source</button>
                    <button type="button" className={CHIP} title="Open in the Video Studio as the first frame" onClick={() => sendToStudio("video", { imageUrl: f.url, prompt: motionPrompt(f.shot) })}>Animate</button>
                    <button type="button" className={CHIP} title="Add to the Assemble timeline as a still" onClick={() => sendToStudio("assemble", { segments: [{ type: "still", url: f.url, name: `Stage · ${f.modelName || "frame"}` }], from: "Camera Stage" })}>Assemble</button>
                    <button type="button" className={CHIP} title="Put the camera back where this frame was shot" onClick={() => { setShot(normalizeShot(f.shot)); setAspect(f.aspect); }}>Reuse camera</button>
                    <a href={f.url} target="_blank" rel="noreferrer" className={CHIP}>Open</a>
                    <button type="button" className={`${CHIP} ml-auto`} onClick={() => setFrames((prev) => prev.filter((x) => x.id !== f.id))}>Remove</button>
                  </div>
                </div>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, step, unit = "", onChange }) {
  const shown = Math.abs(step) >= 1 ? Math.round(value) : Number(value).toFixed(2);
  return (
    <label className="flex flex-col gap-1">
      <span className="flex justify-between text-[11px] text-white/60"><span>{label}</span><span className="text-white/40">{shown}{unit && ` ${unit}`}</span></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-[#22d3ee]" />
    </label>
  );
}
