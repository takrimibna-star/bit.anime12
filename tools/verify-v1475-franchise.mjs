#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "posters.manifest.json"), "utf8"));
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const m = html.match(/const\s+POSTER_MANIFEST\s*=\s*(\{.*?\});/s);
assert.ok(m, "embedded POSTER_MANIFEST must exist");
assert.deepEqual(JSON.parse(m[1]), manifest, "embedded and external manifests must match");
assert.equal(manifest.version, "147.5");
const specs = {
  seed_rascal_does_not_dream_of_bunny_girl_senpai: {
    root: 101291,
    ids: [101291, 104157, 154967, 161474, 171046, 199340],
    formats: ["TV", "MOVIE", "MOVIE", "MOVIE", "TV", "MOVIE"],
    episodes: [13, 1, 1, 1, 13, 1]
  },
  seed_horimiya: {
    root: 124080,
    ids: [124080, 14753, 163132],
    formats: ["TV", "OVA", "TV"],
    episodes: [13, 6, 13]
  }
};
for (const [key, spec] of Object.entries(specs)) {
  const entry = manifest.entries[key];
  assert.ok(entry, `missing ${key}`);
  assert.equal(Number(entry.anilistId), spec.root);
  assert.equal(entry.seasons.length, spec.ids.length);
  assert.deepEqual(entry.seasons.map(s => Number(s.anilistId)), spec.ids);
  assert.deepEqual(entry.seasons.map(s => s.format), spec.formats);
  assert.deepEqual(entry.seasons.map(s => Number(s.episodes)), spec.episodes);
  assert.equal(new Set(spec.ids).size, spec.ids.length, `${key} contains duplicate AniList IDs`);
  for (const row of entry.seasons) {
    assert.equal(Number(row.lockedAnilistId), Number(row.anilistId));
    assert.equal(row.posterLock, "exact-anilist-id");
    assert.ok(row.urls?.some(u => /^https:\/\/s4\.anilist\.co\//.test(u)), `${key}: missing exact AniList cover URL for ${row.fullLabel}`);
  }
}
assert.ok(html.includes("bitanime_v1475_wo_franchise_verified_cache"), "watch-order cache version must be bumped");
assert.ok(html.includes("bitanime_idposter_v1475"), "ID poster cache must be bumped");
assert.ok(html.includes("anime._woVer < 353"), "watch-order schema must be bumped");
assert.ok(html.includes("const rootRowIsExact"), "verified manifest root ID must outrank stale cached root IDs");
assert.ok(html.includes("anime.anilistId = Number(entry.anilistId)"), "library root ID must be corrected from exact manifest");
console.log("PASS: v147.5 targeted franchise identity, order, poster URL, cache and embedded manifest checks.");
