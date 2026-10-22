#!/usr/bin/env node
// Generates the Marketing Studio format cards and avatar presets into public/marketing/,
// plus the studio landing cards in public/hero/.
// Same flags as scripts/generate-thumbnails.mjs (--dry-run, --model=, --concurrency=, --limit=).
//   node scripts/generate-marketing-thumbnails.mjs --dry-run

import { run } from "./generate-thumbnails.mjs";

run(process.argv.slice(2), { only: ["marketing", "hero"] }).catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
