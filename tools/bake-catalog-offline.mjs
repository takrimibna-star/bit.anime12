#!/usr/bin/env node
/**
 * DEPRECATED: the former baker used fuzzy title matching and could not guarantee
 * correct season-specific images. It intentionally remains blocked.
 *
 * For online poster packaging, use the exact-ID pipeline:
 *   node tools/build-canon.mjs
 *   npm install --no-save sharp
 *   node tools/build-posters.mjs
 *   node tools/verify-posters.mjs
 */
console.error("[BLOCKED] This legacy baker is disabled to prevent mismatched anime posters.");
console.error("Use the exact AniList-ID builder in build-canon.mjs and build-posters.mjs instead.");
process.exit(1);
