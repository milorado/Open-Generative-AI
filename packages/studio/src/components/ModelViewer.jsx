"use client";

// A GLB/glTF viewer on plain three.js, loaded in the browser on first use so it
// never runs on the server. Orbit with the mouse or touch (vertical swipes
// still scroll the page), the model turns slowly until you touch it, and
// animated models play their first clip with a picker for the rest.
//
// This replaced Google's <model-viewer>, whose peer range pinned three to
// 0.183. It keeps that look: neutral room lighting, neutral tone mapping, a
// soft shadow under the model and a transparent background. Meshopt-compressed
// GLBs decode in place; Draco ones don't (the app's CSP blocks the remote
// decoder, which was as true under <model-viewer>).

import { useEffect, useRef, useState } from "react";

const ROTATE_DEG_PER_SEC = 30;
const ROTATE_RESUME_MS = 3000;
const LOAD_FAILED = "This model could not be displayed. Download it to open it in Blender or a game engine.";

let modules = null;
const loadThree = () =>
  (modules ||= Promise.all([
    import("three"),
    import("three/examples/jsm/controls/OrbitControls.js"),
    import("three/examples/jsm/loaders/GLTFLoader.js"),
    import("three/examples/jsm/libs/meshopt_decoder.module.js"),
    import("three/examples/jsm/environments/RoomEnvironment.js"),
  ]).then(([THREE, { OrbitControls }, { GLTFLoader }, { MeshoptDecoder }, { RoomEnvironment }]) => ({
    THREE, OrbitControls, GLTFLoader, MeshoptDecoder, RoomEnvironment,
  })).catch((e) => { modules = null; throw e; }));

// GPU buffers, textures (and the ImageBitmaps GLTFLoader decodes them into,
// which the browser doesn't free on its own) and skinned meshes' bone textures.
function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose();
    o.skeleton?.dispose();
    for (const m of [].concat(o.material || [])) {
      for (const value of Object.values(m)) {
        if (!value?.isTexture) continue;
        value.source?.data?.close?.();
        value.dispose();
      }
      m.dispose();
    }
  });
}

export default function ModelViewer({ src, alt = "3D model", autoRotate = true, className = "" }) {
  const hostRef = useRef(null);
  const viewRef = useRef(null);
  const autoRotateRef = useRef(autoRotate);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [clips, setClips] = useState([]);
  const [clip, setClip] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !src) return undefined;
    let disposed = false;
    let cleanup = () => {};
    setState("loading");
    setError(null);
    setClips([]);
    setClip(0);

    loadThree()
      .catch((e) => { throw Object.assign(new Error(`3D viewer failed to load: ${e.message}`), { shown: true }); })
      .then(async ({ THREE, OrbitControls, GLTFLoader, MeshoptDecoder, RoomEnvironment }) => {
        if (disposed) return;
        const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
        renderer.setClearColor(0x000000, 0);
        renderer.outputColorSpace = THREE.SRGBColorSpace;
        renderer.toneMapping = THREE.NeutralToneMapping;
        renderer.toneMappingExposure = 1;
        renderer.shadowMap.enabled = true;
        renderer.shadowMap.type = THREE.PCFShadowMap;
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        const canvas = renderer.domElement;
        canvas.setAttribute("role", "img");
        canvas.setAttribute("aria-label", alt);
        Object.assign(canvas.style, { position: "absolute", inset: "0", width: "100%", height: "100%", display: "block" });
        host.prepend(canvas);

        const scene = new THREE.Scene();
        const pmrem = new THREE.PMREMGenerator(renderer);
        const room = new RoomEnvironment();
        const envTarget = pmrem.fromScene(room, 0.04);
        disposeTree(room);
        scene.environment = envTarget.texture;

        const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 100);
        const controls = new OrbitControls(camera, canvas);
        controls.enableDamping = true;
        controls.enablePan = false;
        // OrbitControls sets touch-action: none; pan-y lets vertical swipes scroll the page.
        canvas.style.touchAction = "pan-y";

        // The shadow: a shadow-only plane lit by a zero-intensity light, so it
        // darkens the floor without changing how the model itself is lit.
        const sun = new THREE.DirectionalLight(0xffffff, 0);
        sun.castShadow = true;
        // A small map with a wide PCF radius reads as a soft contact shadow.
        sun.shadow.mapSize.set(512, 512);
        sun.shadow.radius = 4;
        scene.add(sun, sun.target);
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.35 }));
        floor.rotation.x = -Math.PI / 2;
        floor.receiveShadow = true;
        scene.add(floor);
        controls.maxPolarAngle = Math.PI * 0.6; // a little below the floor, no further

        let model = null;
        let mixer = null;
        let actions = [];
        let frame = 0;
        let visible = true;
        let loaded = false;
        let resumeTimer = 0;
        const timer = new THREE.Timer();
        timer.connect(document); // no jump after the tab was hidden
        const view = { THREE, controls, renderer, autoRotate: false };
        viewRef.current = view;

        const resize = () => {
          const { width, height } = host.getBoundingClientRect();
          if (!width || !height) return;
          renderer.setSize(width, height, false);
          camera.aspect = width / height;
          camera.updateProjectionMatrix();
        };
        const tick = () => {
          frame = 0;
          if (disposed || !visible) return;
          timer.update();
          const dt = timer.getDelta();
          mixer?.update(dt);
          controls.update(dt);
          renderer.render(scene, camera);
          frame = requestAnimationFrame(tick);
        };
        const start = () => { if (!frame && loaded && visible && !disposed) { timer.update(); frame = requestAnimationFrame(tick); } };

        // Turning pauses while the user drags and resumes a few seconds after.
        const onStart = () => { clearTimeout(resumeTimer); controls.autoRotate = false; };
        const onEnd = () => { resumeTimer = setTimeout(() => { controls.autoRotate = view.autoRotate; }, ROTATE_RESUME_MS); };
        controls.addEventListener("start", onStart);
        controls.addEventListener("end", onEnd);

        const sizer = new ResizeObserver(resize);
        sizer.observe(host);
        const seen = new IntersectionObserver((entries) => {
          visible = entries[entries.length - 1].isIntersecting;
          if (visible) start();
        });
        seen.observe(host);

        const manager = new THREE.LoadingManager();
        cleanup = () => {
          manager.abort();
          cancelAnimationFrame(frame);
          clearTimeout(resumeTimer);
          sizer.disconnect();
          seen.disconnect();
          controls.removeEventListener("start", onStart);
          controls.removeEventListener("end", onEnd);
          controls.dispose();
          mixer?.stopAllAction();
          if (model) disposeTree(model);
          floor.geometry.dispose();
          floor.material.dispose();
          sun.dispose();
          envTarget.dispose();
          pmrem.dispose();
          timer.dispose();
          renderer.dispose();
          // dispose() keeps the WebGL context until the canvas is collected, and
          // browsers cap live contexts at ~16: let it go now.
          renderer.forceContextLoss();
          canvas.remove();
          if (viewRef.current === view) viewRef.current = null;
        };

        const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);
        let gltf;
        try {
          gltf = await loader.loadAsync(src);
        } catch {
          throw Object.assign(new Error(LOAD_FAILED), { shown: true });
        }
        if (disposed) { disposeTree(gltf.scene); return; }
        model = gltf.scene;
        model.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.frustumCulled = false; } });
        scene.add(model);

        // Frame it: centre on the origin, stand it on the floor, fit the camera.
        const box = new THREE.Box3().setFromObject(model, true);
        if (box.isEmpty()) throw Object.assign(new Error(LOAD_FAILED), { shown: true });
        const center = box.getCenter(new THREE.Vector3());
        model.position.set(-center.x, -box.min.y, -center.z);
        const size = box.getSize(new THREE.Vector3());
        const radius = Math.max(size.length() / 2, 1e-3);
        const target = new THREE.Vector3(0, size.y / 2, 0);
        // Fit the bounding sphere in the narrower of the two fields of view
        // (portrait frames on phones are narrower across than up and down).
        resize();
        const vfov = THREE.MathUtils.degToRad(camera.fov);
        const halfFov = Math.min(vfov, 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect)) / 2;
        const fit = radius / Math.sin(halfFov);
        camera.near = radius / 100;
        camera.far = radius * 100;
        camera.updateProjectionMatrix();
        // Slightly above, about 15 degrees, like <model-viewer>'s default orbit.
        const lift = THREE.MathUtils.degToRad(15);
        camera.position.copy(target).add(new THREE.Vector3(0, Math.sin(lift), Math.cos(lift)).multiplyScalar(fit * 1.05));
        controls.target.copy(target);
        controls.minDistance = radius * 0.5;
        controls.maxDistance = fit * 3;
        controls.autoRotateSpeed = (ROTATE_DEG_PER_SEC / 360) * 60; // OrbitControls: 1.0 = one turn per 60 s
        view.autoRotate = autoRotateRef.current;
        controls.autoRotate = view.autoRotate;
        controls.update();

        floor.scale.setScalar(radius * 6);
        floor.position.y = -radius * 1e-3; // just under the model's base, so they don't z-fight
        sun.position.set(0, radius * 4, 0);
        Object.assign(sun.shadow.camera, { left: -radius * 2, right: radius * 2, top: radius * 2, bottom: -radius * 2, near: radius, far: radius * 8 });
        sun.shadow.camera.updateProjectionMatrix();

        // Animated models (rigged + retargeted) carry one clip per animation.
        if (gltf.animations.length) {
          mixer = new THREE.AnimationMixer(model);
          actions = gltf.animations.map((c) => mixer.clipAction(c));
          actions[0].play();
          view.playClip = (i) => actions.forEach((a, j) => (j === i ? a.reset().play() : a.stop()));
          setClips(gltf.animations.map((c, i) => c.name || `Clip ${i + 1}`));
        }

        loaded = true;
        start();
        setState("ready");
      })
      .catch((e) => {
        if (disposed) return;
        setError(e.shown ? e.message : LOAD_FAILED);
        setState("error");
      });

    return () => {
      disposed = true;
      cleanup();
    };
    // `alt` only labels the canvas; a new label doesn't need a new viewer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  useEffect(() => {
    autoRotateRef.current = autoRotate;
    const view = viewRef.current;
    if (view) { view.autoRotate = autoRotate; view.controls.autoRotate = autoRotate; }
  }, [autoRotate]);

  const playClip = (i) => {
    setClip(i);
    viewRef.current?.playClip?.(i);
  };

  // The wrapper anchors the canvas and the clip picker; keep the caller's
  // positioning (e.g. absolute inset-0) and only add `relative` when it has none.
  const positioned = /(^|\s)(absolute|fixed|relative|sticky)(\s|$)/.test(className);
  return (
    <div ref={hostRef} className={`${positioned ? "" : "relative "}${className}`}>
      {state === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center text-[12px] text-white/40 pointer-events-none">Loading 3D model…</div>
      )}
      {state === "error" && (
        <div className="absolute inset-0 flex items-center justify-center text-center text-[12px] text-white/50 px-6">{error}</div>
      )}
      {clips.length > 0 && state === "ready" && (
        <label className="absolute bottom-3 left-3 flex items-center gap-2 rounded-lg bg-black/60 border border-white/10 px-2 py-1 text-[11px] text-white/70">
          Animation
          <select value={clip} onChange={(e) => playClip(Number(e.target.value))} className="bg-transparent text-white text-[11px] focus:outline-none">
            {clips.map((name, i) => <option key={i} value={i} className="bg-black">{name}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}
