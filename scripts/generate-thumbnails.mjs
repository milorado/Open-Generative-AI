#!/usr/bin/env node
// Generates the studio's local thumbnails with fal and saves them under public/.
//
// What to generate is declared in packages/studio/src/components/localMedia.manifest.json:
// each set has a public/ sub-directory and items { id: { label, prompt, file } }.
// `file` is null until the image exists; the studios render a gradient placeholder
// for anything without a file, so this script is optional but makes the UI nicer.
//
// Usage:
//   node scripts/generate-thumbnails.mjs [--dry-run] [--only=influencer,marketing,hero]
//        [--model=fal-ai/flux/schnell|fal-ai/nano-banana-pro] [--concurrency=4] [--limit=N]
//
// Needs FAL_KEY in the environment (or in .env.local). Idempotent: an item whose
// file already exists in public/ is skipped (and recorded in the manifest), so a
// re-run only fills the gaps. To redo one image, delete its file and run again.

import fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST_PATH = path.join(ROOT, "packages/studio/src/components/localMedia.manifest.json");
const PUBLIC_DIR = path.join(ROOT, "public");
const EXTENSIONS = ["webp", "jpg", "jpeg", "png"];
const MODELS = ["fal-ai/flux/schnell", "fal-ai/nano-banana-pro"];

function parseArgs(argv) {
  const opts = { dryRun: false, only: null, model: MODELS[0], concurrency: 4, limit: Infinity };
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-n") opts.dryRun = true;
    else if (arg.startsWith("--only=")) opts.only = arg.slice(7).split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith("--model=")) opts.model = arg.slice(8);
    else if (arg.startsWith("--concurrency=")) opts.concurrency = Math.max(1, Number(arg.slice(14)) || 1);
    else if (arg.startsWith("--limit=")) opts.limit = Math.max(0, Number(arg.slice(8)) || 0);
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!MODELS.includes(opts.model)) throw new Error(`--model must be one of: ${MODELS.join(", ")}`);
  return opts;
}

// `--only=marketing` matches every set whose name starts with it (marketing-formats, marketing-avatars).
function selectSets(manifest, only) {
  const names = Object.keys(manifest.sets);
  if (!only) return names;
  const picked = names.filter((name) => only.some((o) => name === o || name.startsWith(`${o}-`)));
  const unknown = only.filter((o) => !names.some((name) => name === o || name.startsWith(`${o}-`)));
  if (unknown.length) throw new Error(`Unknown set(s): ${unknown.join(", ")}. Available: ${names.join(", ")}`);
  return picked;
}

function findExisting(dir, id) {
  for (const ext of EXTENSIONS) {
    const file = `${id}.${ext}`;
    if (existsSync(path.join(PUBLIC_DIR, dir, file))) return file;
  }
  return null;
}

function readFalKey() {
  if (process.env.FAL_KEY) return process.env.FAL_KEY;
  for (const name of [".env.local", ".env"]) {
    const p = path.join(ROOT, name);
    if (!existsSync(p)) continue;
    const line = readFileSync(p, "utf8").split(/\r?\n/).find((l) => /^\s*FAL_KEY\s*=/.test(l));
    const value = line?.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
    if (value) return value;
  }
  return null;
}

function buildInput(model, set, item) {
  if (model === "fal-ai/nano-banana-pro") {
    return { prompt: item.prompt, num_images: 1, aspect_ratio: set.aspect_ratio || "1:1", resolution: "1K", output_format: "webp" };
  }
  return {
    prompt: item.prompt,
    num_images: 1,
    image_size: set.image_size || "square",
    num_inference_steps: 4,
    output_format: "jpeg",
    enable_safety_checker: true,
  };
}

function extFor(contentType, url) {
  if (/webp/.test(contentType || "")) return "webp";
  if (/png/.test(contentType || "")) return "png";
  if (/jpe?g/.test(contentType || "")) return "jpg";
  const fromUrl = (url.split("?")[0].split(".").pop() || "").toLowerCase();
  return fromUrl === "jpeg" ? "jpg" : EXTENSIONS.includes(fromUrl) ? fromUrl : "jpg";
}

async function writeManifest(manifest) {
  const tmp = `${MANIFEST_PATH}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.rename(tmp, MANIFEST_PATH);
}

async function runPool(tasks, concurrency) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (next < tasks.length) await tasks[next++]();
  });
  await Promise.all(workers);
}

export async function run(argv = process.argv.slice(2), defaults = {}) {
  const opts = { ...parseArgs(argv) };
  if (!opts.only && defaults.only) opts.only = defaults.only;
  if (opts.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    return;
  }

  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
  const setNames = selectSets(manifest, opts.only);

  // Reconcile the manifest with what is on disk before deciding what is missing.
  let manifestChanged = false;
  const todo = [];
  for (const name of setNames) {
    const set = manifest.sets[name];
    let present = 0;
    for (const [id, item] of Object.entries(set.items)) {
      const existing = findExisting(set.dir, id);
      if (existing) {
        present++;
        if (item.file !== existing) { item.file = existing; manifestChanged = true; }
      } else {
        if (item.file) { item.file = null; manifestChanged = true; }
        todo.push({ name, set, id, item });
      }
    }
    console.log(`${name}: ${present}/${Object.keys(set.items).length} present in public/${set.dir}/`);
  }

  const batch = todo.slice(0, opts.limit);
  if (opts.dryRun) {
    if (manifestChanged) console.log("(manifest would be updated to match files on disk)");
    console.log(`\nDry run — would generate ${batch.length} image(s) with ${opts.model}:`);
    for (const { set, id, item } of batch) {
      console.log(`  public/${set.dir}/${id}.${opts.model === "fal-ai/nano-banana-pro" ? "webp" : "jpg"}  — ${item.prompt.slice(0, 90)}${item.prompt.length > 90 ? "…" : ""}`);
    }
    if (batch.length < todo.length) console.log(`  … and ${todo.length - batch.length} more (raise --limit)`);
    return;
  }

  if (manifestChanged) await writeManifest(manifest);
  if (!batch.length) { console.log(todo.length ? `Skipped ${todo.length} missing image(s) (--limit=0).` : "Nothing to generate."); return; }

  const key = readFalKey();
  if (!key) {
    console.error("FAL_KEY is not set (environment or .env.local). Use --dry-run to preview.");
    process.exitCode = 1;
    return;
  }
  const { createFalClient } = await import("@fal-ai/client");
  const fal = createFalClient({ credentials: key });

  console.log(`\nGenerating ${batch.length} image(s) with ${opts.model} (concurrency ${opts.concurrency})…`);
  let done = 0;
  let failed = 0;
  let writeChain = Promise.resolve();
  await runPool(batch.map(({ set, id, item }) => async () => {
    try {
      const { data } = await fal.subscribe(opts.model, { input: buildInput(opts.model, set, item) });
      const image = data?.images?.[0];
      if (!image?.url) throw new Error("no image in response");
      const res = await fetch(image.url);
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const file = `${id}.${extFor(image.content_type || res.headers.get("content-type"), image.url)}`;
      await fs.mkdir(path.join(PUBLIC_DIR, set.dir), { recursive: true });
      await fs.writeFile(path.join(PUBLIC_DIR, set.dir, file), Buffer.from(await res.arrayBuffer()));
      item.file = file;
      // Save progress after every image so an interrupted run keeps what it made.
      writeChain = writeChain.then(() => writeManifest(manifest));
      await writeChain;
      done++;
      console.log(`  [${done + failed}/${batch.length}] public/${set.dir}/${file}`);
    } catch (err) {
      failed++;
      console.error(`  [${done + failed}/${batch.length}] ${set.dir}/${id} failed: ${err?.body?.detail ? JSON.stringify(err.body.detail) : err.message}`);
    }
  }), opts.concurrency);

  console.log(`\nDone: ${done} generated, ${failed} failed.${failed ? " Re-run to retry the failures." : ""}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((err) => { console.error(err.message || err); process.exitCode = 1; });
}
