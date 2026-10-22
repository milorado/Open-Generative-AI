#!/usr/bin/env node
// Generates the AI Influencer Studio option tiles into public/influencer/.
// Same flags as scripts/generate-thumbnails.mjs (--dry-run, --model=, --concurrency=, --limit=);
// this wrapper just defaults to the "influencer" set.
//   node scripts/generate-influencer-thumbnails.mjs --dry-run
//   FAL_KEY=... node scripts/generate-influencer-thumbnails.mjs

import { run } from "./generate-thumbnails.mjs";

run(process.argv.slice(2), { only: ["influencer"] }).catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
