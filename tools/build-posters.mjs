#!/usr/bin/env node
/**
 * BitAnime Pro v147.0 — ID-Locked Poster Pipeline
 * Resolves official anime & per-season IDs once, applies strict quality gates,
 * downloads & encodes local WebP posters (<= 25 MB budget) + 24x36 LQIP,
 * writes posters.manifest.json, inlines minified manifest into index.html,
 * and generates poster_report.html for visual review.
 *
 * Usage:
 *   npm install --no-save sharp (required for real WebP encoding + validation)
 *   node tools/build-posters.mjs
 *   node tools/build-posters.mjs --force   (ignore incremental cache)
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(ROOT, "posters.manifest.json");
const OVERRIDES_PATH = path.join(__dirname, "poster_overrides.json");
const CACHE_DIR = path.join(__dirname, ".cache");
const POSTERS_DIR = path.join(ROOT, "posters");
const REPORT_PATH = path.join(ROOT, "poster_report.html");
const INDEX_CANDIDATES = [
  path.join(ROOT, "index.html"),
  path.join(ROOT, "android", "app", "src", "main", "assets", "public", "index.html")
];

const ALLOW_HOSTS = new Set(["s4.anilist.co", "cdn.myanimelist.net", "media.kitsu.app", "anirankhq.cc", "www.hindustantimes.com", "a.storyblok.com", "www.manga-news.com"]);
const BLOCKED_URL_RE = /(default\.jpg|questionmark_23|apple-touch-icon|no_image|placeholder|missing_original)/i;
const MIN_WIDTH = 300;
const MIN_HEIGHT = 430;
const MIN_RATIO = 0.62;
const MAX_RATIO = 0.74;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MB total budget
const FORCE_REBUILD = process.argv.includes("--force");

let sharp = null;
try {
  const mod = await import("sharp");
  sharp = mod.default || mod;
} catch {
  console.error("[BLOCKED] `sharp` is required. Run `npm install --no-save sharp`. Refusing to write JPEG/PNG bytes with a .webp extension.");
}

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(POSTERS_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (base) => base + Math.floor(Math.random() * 250);

function normalizeTitle(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/½/g, " 1 2 ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenSimilarity(a, b) {
  const ta = new Set(normalizeTitle(a).split(" ").filter((w) => w.length >= 2));
  const tb = new Set(normalizeTitle(b).split(" ").filter((w) => w.length >= 2));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

// Per-host rate limiter with Retry-After + exponential backoff + jitter
const hostState = {
  anilist: { last: 0, gap: 750 },
  jikan: { last: 0, gap: 420 },
  kitsu: { last: 0, gap: 350 },
  cdn: { last: 0, gap: 80 }
};

async function pacedFetch(hostKey, url, options = {}, maxRetries = 4) {
  const st = hostState[hostKey] || hostState.cdn;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const wait = Math.max(0, st.gap - (Date.now() - st.last));
    if (wait > 0) await sleep(wait);
    st.last = Date.now();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        const ra = parseInt(res.headers.get("retry-after") || "0", 10);
        const backoff = ra > 0 ? ra * 1000 : jitter(1200 * Math.pow(2, attempt));
        console.warn(`[${hostKey}] HTTP ${res.status}, retrying in ${backoff}ms...`);
        await sleep(Math.min(backoff, 30000));
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      if (attempt === maxRetries) throw err;
      await sleep(jitter(900 * Math.pow(2, attempt)));
    }
  }
  throw new Error(`Exceeded retries for ${url}`);
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

async function queryAniList(query, variables = {}) {
  const res = await pacedFetch("anilist", "https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query, variables })
  });
  if (!res.ok) return null;
  return res.json();
}

// 1. Resolve single seed title -> best AniList candidate + confidence
function exactTitleMatch(entry, media) {
  const wanted = new Set([normalizeTitle(entry?.title), normalizeTitle(entry?.alias)].filter(Boolean));
  const actual = [media?.title?.english, media?.title?.romaji, ...(media?.synonyms || [])]
    .map(normalizeTitle).filter(Boolean);
  return actual.some((name) => wanted.has(name));
}

async function resolveSeedId(entry, override) {
  // IDs already present in the source or explicitly curated are candidates only;
  // the fetched Media record is still title-checked before any poster is accepted.
  if (override?.anilistId) return { anilistId: Number(override.anilistId), malId: Number(override.malId || 0) || null, confidence: 1.0, source: "override" };
  if (entry.anilistId) return { anilistId: Number(entry.anilistId), malId: Number(entry.malId || 0) || null, confidence: 1.0, source: "manifest" };

  const queries = [entry.alias, entry.title].filter((v, i, arr) => v && arr.indexOf(v) === i);
  const exactHits = new Map();
  for (const q of queries) {
    const json = await queryAniList(
      `query($s:String){ Page(page:1,perPage:20){ media(search:$s,type:ANIME,isAdult:false,sort:[SEARCH_MATCH,POPULARITY_DESC]){ id idMal format seasonYear episodes popularity title{english romaji} synonyms } } }`,
      { s: q }
    );
    for (const media of (json?.data?.Page?.media || [])) {
      if (exactTitleMatch(entry, media)) exactHits.set(Number(media.id), media);
    }
  }
  const hits = [...exactHits.values()];
  const preferred = hits.filter((m) => entry.category === "movies" ? m.format === "MOVIE" : ["TV", "ONA"].includes(m.format));
  const candidates = preferred.length ? preferred : hits;
  // Ambiguous exact-title matches are sent to human review; popularity is never used to guess.
  if (candidates.length !== 1) {
    return { anilistId: null, malId: null, confidence: 0, source: candidates.length ? "ambiguous-exact-match" : "no-exact-match", matchedTitle: candidates.map((m) => m.title?.english || m.title?.romaji).join(" | ") };
  }
  const m = candidates[0];
  return { anilistId: Number(m.id), malId: Number(m.idMal || 0) || null, confidence: 1.0, source: "exact-title", matchedTitle: m.title?.english || m.title?.romaji };
}

// 2. Batch-fetch AniList metadata + relations graph in chunks of 50
async function fetchAniListBatch50(ids) {
  const out = new Map();
  const unique = [...new Set(ids.filter((x) => Number(x) > 0))];
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50);
    console.log(`[AniList batch] Fetching ${i + 1}..${i + batch.length} of ${unique.length}...`);
    const json = await queryAniList(
      `query($ids:[Int]){ Page(page:1,perPage:50){ media(id_in:$ids,type:ANIME){
        id idMal type format seasonYear episodes duration status popularity
        startDate{year month day}
        title{romaji english} synonyms
        coverImage{extraLarge large color}
        relations{ edges{ relationType node{
          id idMal type format seasonYear episodes duration status popularity
          startDate{year month day}
          title{romaji english} synonyms
          coverImage{extraLarge large color}
        }}}
      }}}`,
      { ids: batch }
    );
    for (const m of json?.data?.Page?.media || []) {
      out.set(m.id, m);
    }
  }
  return out;
}

// 3. Jikan /anime/{malId} fallback (strict <= 3 req/s)
async function fetchJikanByMalId(malId) {
  if (!malId) return null;
  const cacheFile = path.join(CACHE_DIR, `jikan_${malId}.json`);
  if (!FORCE_REBUILD && fs.existsSync(cacheFile)) return readJsonSafe(cacheFile, null);
  const res = await pacedFetch("jikan", `https://api.jikan.moe/v4/anime/${malId}`);
  if (!res.ok) return null;
  const json = await res.json();
  const url = json?.data?.images?.jpg?.large_image_url || json?.data?.images?.webp?.large_image_url || "";
  const data = { malId, url };
  fs.writeFileSync(cacheFile, JSON.stringify(data));
  return data;
}

// 4. Quality Gate: Host allow-list, HTTP 200, image/*, portrait ratio 0.62..0.74, min 300x430, non-blank heuristic
async function downloadAndValidate(url, rejectUrls = []) {
  if (!url || BLOCKED_URL_RE.test(url) || rejectUrls.includes(url)) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!ALLOW_HOSTS.has(parsed.hostname.toLowerCase())) return null;

  const res = await pacedFetch("cdn", url, { headers: { Accept: "image/*" } }, 2);
  if (!res.ok) return null;
  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  if (!ct.startsWith("image/")) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 4096) return null;

  let w = 0, h = 0, isBlankLogo = false;
  if (sharp) {
    try {
      const img = sharp(buf);
      const meta = await img.metadata();
      w = meta.width || 0;
      h = meta.height || 0;
      if (w < MIN_WIDTH || h < MIN_HEIGHT) return null;
      const ratio = w / h;
      if (ratio < MIN_RATIO || ratio > MAX_RATIO) return null;

      // Blank/teaser-logo heuristic: reject if >60% pixels fall in a tiny quantized color bucket
      const { data } = await img.resize(32, 48, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const buckets = new Map();
      const totalPx = 32 * 48;
      let maxBucket = 0;
      for (let i = 0; i < data.length; i += 3) {
        const key = `${data[i] >> 4}_${data[i + 1] >> 4}_${data[i + 2] >> 4}`;
        const n = (buckets.get(key) || 0) + 1;
        buckets.set(key, n);
        if (n > maxBucket) maxBucket = n;
      }
      if (maxBucket / totalPx > 0.60) isBlankLogo = true;
    } catch {
      return null;
    }
  }
  if (isBlankLogo) return null;

  const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
  return { buf, w: w || 460, h: h || 650, sha1, url };
}

async function encodeWebpAndLqip(buf, outFile, quality = 80, maxW = 460, maxH = 650) {
  if (sharp) {
    const outBuf = await sharp(buf)
      .resize(maxW, maxH, { fit: "inside", withoutEnlargement: true })
      .webp({ quality })
      .toBuffer();
    fs.writeFileSync(outFile, outBuf);
    const meta = await sharp(outBuf).metadata();
    const lqipBuf = await sharp(buf)
      .resize(24, 36, { fit: "cover" })
      .blur(2)
      .webp({ quality: 45 })
      .toBuffer();
    return {
      w: meta.width || 460,
      h: meta.height || 650,
      bytes: outBuf.length,
      lqip: `data:image/webp;base64,${lqipBuf.toString("base64")}`
    };
  }
  throw new Error("sharp is required to create valid local WebP posters");
}

function dateNum(d, fallbackYear = 0) {
  return (Number(d?.year || fallbackYear) || 9999) * 10000 + (Number(d?.month) || 12) * 100 + (Number(d?.day) || 31);
}

async function buildSeasonsFromRelations(rootMedia, sharedMediaCache) {
  const validFormats = new Set(["TV", "MOVIE", "ONA", "OVA", "SPECIAL"]);
  const junk = /(recap|summary|digest|remaster|special edition|picture drama|music video|mini anime|chibi|fan letter|one piece log)/i;
  if (!rootMedia?.id) return [];
  const nodes = new Map();
  const seen = new Set();
  const queue = [Number(rootMedia.id)];
  sharedMediaCache.set(Number(rootMedia.id), rootMedia);

  while (queue.length && nodes.size < 160) {
    const wave = [...new Set(queue.splice(0, 50))].filter((id) => id > 0 && !seen.has(id));
    if (!wave.length) continue;
    wave.forEach((id) => seen.add(id));
    const missing = wave.filter((id) => !sharedMediaCache.has(id));
    if (missing.length) {
      const fetched = await fetchAniListBatch50(missing);
      for (const [id, media] of fetched) sharedMediaCache.set(Number(id), media);
    }
    for (const id of wave) {
      const media = sharedMediaCache.get(id);
      if (!media) continue;
      nodes.set(id, media);
      for (const edge of (media.relations?.edges || [])) {
        if (!["PREQUEL", "SEQUEL"].includes(edge.relationType)) continue;
        const childId = Number(edge.node?.id) || 0;
        if (childId && !seen.has(childId) && !queue.includes(childId)) queue.push(childId);
      }
    }
  }

  const released = [...nodes.values()].filter((m) => {
    if (!m || !validFormats.has(m.format)) return false;
    if (m.status === "NOT_YET_RELEASED" || m.status === "CANCELLED") return false;
    if (junk.test(`${m.title?.english || ""} ${m.title?.romaji || ""}`)) return false;
    if (m.format === "ONA" && (Number(m.episodes) || 0) < 6) return false;
    if (m.format === "MOVIE" && Number(m.duration) > 0 && Number(m.duration) < 40) return false;
    // These nodes are only reachable through PREQUEL/SEQUEL edges above.
    if ((m.format === "OVA" || m.format === "SPECIAL") && ((Number(m.episodes) || 0) < 1 || (Number(m.duration) > 0 && Number(m.duration) < 5))) return false;
    return true;
  });
  released.sort((a, b) => dateNum(a.startDate, a.seasonYear) - dateNum(b.startDate, b.seasonYear) || Number(a.id) - Number(b.id));
  return released.filter((m, i, arr) => arr.findIndex((x) => Number(x.id) === Number(m.id)) === i);
}

function generateReportHtml(reportRows) {
  const ok = reportRows.filter((r) => r.status === "OK").length;
  const warn = reportRows.filter((r) => r.status === "WARN").length;
  const fail = reportRows.filter((r) => r.status === "FAIL").length;
  const cards = reportRows.map((r) => {
    const badge = r.status === "OK" ? "✅" : r.status === "WARN" ? "⚠️" : "❌";
    const imgSrc = r.preview || "";
    return `<div class="card ${r.status.toLowerCase()}">
      <div class="thumb">${imgSrc ? `<img src="${imgSrc}" loading="lazy" alt="">` : `<div class="empty">NO POSTER</div>`}</div>
      <div class="meta">
        <div class="row"><b>${badge} ${r.title.replace(/</g, "&lt;")}</b></div>
        <div class="sub">Key: ${r.key} · MAL: ${r.malId || "—"} · AL: ${r.anilistId || "—"}</div>
        <div class="sub">Src: ${r.source} · Conf: ${r.confidence} · ${r.note || ""}</div>
      </div>
    </div>`;
  }).join("\n");

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>BitAnime v147.2 Poster Report</title>
<style>
body{margin:0;padding:20px;background:#0a0b0f;color:#eef2f7;font-family:system-ui,sans-serif}
h1{margin:0 0 8px} .stats{display:flex;gap:14px;margin-bottom:18px;font-size:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:12px}
.card{background:#13161f;border:1px solid #262b38;border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.card.fail{border-color:#e11d48} .card.warn{border-color:#f59e0b}
.thumb{aspect-ratio:2/3;background:#06070a;display:flex;align-items:center;justify-content:center}
.thumb img{width:100%;height:100%;object-fit:cover}
.empty{font-size:11px;color:#fb7185;font-weight:700}
.meta{padding:8px;font-size:11px;line-height:1.35}
.sub{color:#94a3b8;font-size:10px;margin-top:2px;word-break:break-all}
</style></head><body>
<h1>BitAnime Pro v147.2 — Poster Contact Sheet</h1>
<div class="stats"><span>Total: <b>${reportRows.length}</b></span><span>✅ OK: <b>${ok}</b></span><span>⚠️ Warn: <b>${warn}</b></span><span>❌ Missing: <b>${fail}</b></span></div>
<div class="grid">${cards}</div></body></html>`;
}

function inlineManifestIntoIndexHtml(manifestObj) {
  const minified = JSON.stringify(manifestObj);
  const startTag = "/*__BITANIME_POSTER_MANIFEST_START__*/";
  const endTag = "/*__BITANIME_POSTER_MANIFEST_END__*/";
  for (const idxPath of INDEX_CANDIDATES) {
    if (!fs.existsSync(idxPath)) continue;
    const raw = fs.readFileSync(idxPath, "utf8");
    const s = raw.indexOf(startTag);
    const e = raw.indexOf(endTag);
    if (s !== -1 && e !== -1 && e > s) {
      const updated = raw.slice(0, s + startTag.length) + "\nconst POSTER_MANIFEST = " + minified + ";\n" + raw.slice(e);
      fs.writeFileSync(idxPath, updated, "utf8");
      console.log(`[inline] Updated inlined POSTER_MANIFEST in ${path.relative(ROOT, idxPath)}`);
    }
  }
}

function readBackupAnimeList(file) {
  if (!file) return [];
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(raw)) return raw;
  const list = raw.animeList || raw.anime || raw.catalog || raw.library || raw.data?.animeList || [];
  return Array.isArray(list) ? list : [];
}

function categoryFromBackup(a) {
  const raw = String(a?.category || a?.categoryId || a?.categoryName || "action").toLowerCase();
  return /movie|film/.test(raw) ? "movies" : (raw || "action");
}

function mergeBackupIntoManifest(manifest, backupPath) {
  if (!backupPath) return 0;
  if (!fs.existsSync(backupPath)) throw new Error(`Backup file not found: ${backupPath}`);
  const list = readBackupAnimeList(backupPath);
  const entries = manifest.entries || (manifest.entries = {});
  const byNorm = new Map(Object.entries(entries).map(([key, value]) => [normalizeTitle(value.title || key), value]));
  let added = 0;
  for (const a of list) {
    const title = String(a?.title || a?.name || "").trim();
    const nt = normalizeTitle(title);
    if (!nt) continue;
    const existing = byNorm.get(nt);
    if (existing) {
      // Backup IDs are candidates only; the AniList record is title-verified later.
      if (!existing.anilistId && Number(a.anilistId) > 0) existing.anilistId = Number(a.anilistId);
      if (!existing.malId && Number(a.malId) > 0) existing.malId = Number(a.malId);
      if (!existing.alias && a.alias) existing.alias = String(a.alias);
      continue;
    }
    const key = `backup_${nt.replace(/\s+/g, "_")}`;
    entries[key] = {
      title,
      normTitle: nt,
      alias: String(a.alias || a.romaji || ""),
      category: categoryFromBackup(a),
      anilistId: Number(a.anilistId) || null,
      malId: Number(a.malId) || null,
      color: a.color || "#e11d48",
      needsBuild: true,
      poster: { local: "", urls: [], w: 0, h: 0, sha1: null, lqip: null },
      seasons: []
    };
    byNorm.set(nt, entries[key]);
    added++;
  }
  console.log(`[backup] Merged ${added} new titles from ${list.length} backup rows; total catalog=${Object.keys(entries).length}`);
  return added;
}

async function main() {
  if (!sharp) {
    console.error("[BLOCKED] Install sharp first: npm install --no-save sharp");
    process.exitCode = 1;
    return;
  }
  const backupArg = process.argv.findIndex((x) => x === "--backup");
  const backupPath = backupArg >= 0 ? process.argv[backupArg + 1] : "";
  const expectedArg = process.argv.find((x) => x.startsWith("--expected="));
  const expectedCount = Number(expectedArg?.split("=")[1] || process.env.EXPECTED_CATALOG_COUNT || 0);
  const manifest = readJsonSafe(MANIFEST_PATH, { schema: 1, entries: {} });
  mergeBackupIntoManifest(manifest, backupPath);
  const overridesWrap = readJsonSafe(OVERRIDES_PATH, { overrides: {} });
  const overrides = overridesWrap.overrides || {};

  const oldEntries = Object.values(manifest.entries || {});
  console.log(`[build-posters] Resolving IDs for ${oldEntries.length} titles...`);
  if (expectedCount && oldEntries.length !== expectedCount) {
    throw new Error(`Expected exactly ${expectedCount} catalog entries, found ${oldEntries.length}. Export/merge the complete library backup first.`);
  }

  const resolved = [];
  for (const entry of oldEntries) {
    const ov = overrides[entry.title] || {};
    const idInfo = await resolveSeedId(entry, ov);
    if (idInfo.confidence < 0.72) {
      overrides[entry.title] = {
        ...(ov || {}),
        status: "TODO",
        anilistId: idInfo.anilistId,
        malId: idInfo.malId,
        confidence: idInfo.confidence,
        note: `Low confidence (${idInfo.confidence}) matched "${idInfo.matchedTitle || "none"}" — please verify manually.`
      };
    }
    resolved.push({ entry, ov, idInfo });
  }

  // Batch fetch all resolved AniList IDs in pages of 50. The result is title-checked below.
  const mediaMap = await fetchAniListBatch50(resolved.map((r) => r.idInfo.anilistId));
  const graphCache = new Map(mediaMap);

  const newEntries = {};
  const franchiseSha1 = new Map();
  const reportRows = [];

  for (const { entry, ov, idInfo } of resolved) {
    let media = idInfo.anilistId ? mediaMap.get(Number(idInfo.anilistId)) : null;
    const mediaIsExact = Boolean(media && exactTitleMatch(entry, media));
    if (!mediaIsExact) {
      const reviewNote = `NO POSTER: AniList ID ${idInfo.anilistId || "missing"} did not prove an exact title match (${idInfo.matchedTitle || media?.title?.english || media?.title?.romaji || idInfo.source || "unresolved"}). Add a reviewed exact AniList ID; do not guess.`;
      overrides[entry.title] = { ...(ov || {}), status: "TODO", note: reviewNote };
      const failKey = `unresolved_${normalizeTitle(entry.title).replace(/\s+/g, "_")}`;
      newEntries[failKey] = {
        title: entry.title, normTitle: normalizeTitle(entry.title), alias: entry.alias || "",
        category: entry.category || "action", anilistId: null, malId: null,
        color: entry.color || "#e11d48", needsBuild: true,
        poster: { local: "", urls: [], w: 0, h: 0, sha1: null, lqip: null },
        seasons: []
      };
      reportRows.push({ key: failKey, title: entry.title, malId: null, anilistId: idInfo.anilistId || null,
        source: "UNRESOLVED", confidence: 0, preview: "", status: "FAIL", note: reviewNote });
      continue;
    }

    const anilistId = Number(media.id);
    const malId = Number(media.idMal || 0) || null; // always use AniList's linked MAL ID, never a stale override
    const claimedMalId = Number(ov.malId || entry.malId || 0);
    if (claimedMalId && malId && claimedMalId !== malId) {
      const note = `MAL ID conflict: app/override claims ${claimedMalId}, AniList reports ${malId}. Review the identity before publishing.`;
      overrides[entry.title] = { ...(ov || {}), status: "TODO", note };
      reportRows.push({ key: `conflict_${anilistId}`, title: entry.title, malId, anilistId, source: "ID-CONFLICT", confidence: 0, preview: "", status: "FAIL", note });
      continue;
    }
    const stableKey = malId ? String(malId) : `al_${anilistId}`;

    const candidateUrls = [];
    if (ov.verified === true && ov.preferredUrl) candidateUrls.push(ov.preferredUrl);
    if (media.coverImage?.extraLarge) candidateUrls.push(media.coverImage.extraLarge);
    if (media.coverImage?.large) candidateUrls.push(media.coverImage.large);
    if (malId) {
      const jk = await fetchJikanByMalId(malId).catch(() => null);
      if (jk?.url) candidateUrls.push(jk.url);
    }

    const rejectUrls = Array.isArray(ov.rejectUrls) ? ov.rejectUrls : [];
    let winner = null;
    for (const u of [...new Set(candidateUrls)]) {
      const checked = await downloadAndValidate(u, rejectUrls).catch(() => null);
      if (!checked) continue;
      if (franchiseSha1.has(checked.sha1) && franchiseSha1.get(checked.sha1) !== stableKey) {
        console.warn(`[dup-rejected] ${entry.title} shared hash with ${franchiseSha1.get(checked.sha1)}, trying next...`);
        continue;
      }
      winner = checked;
      franchiseSha1.set(checked.sha1, stableKey);
      break;
    }

    const localRel = winner ? `posters/${stableKey}.webp` : "";
    const localAbs = localRel ? path.join(ROOT, localRel) : "";
    let encoded = { w: winner?.w || 0, h: winner?.h || 0, lqip: null, bytes: 0 };
    if (winner) encoded = await encodeWebpAndLqip(winner.buf, localAbs, 80, 460, 650);
    else {
      const staleMain = path.join(POSTERS_DIR, `${stableKey}.webp`);
      if (fs.existsSync(staleMain)) fs.unlinkSync(staleMain);
    }

    // Each season is downloaded from the exact media ID's own AniList cover / linked MAL record.
    // Missing or duplicate art stays missing; it is NEVER replaced with the franchise/main poster.
    const relNodes = await buildSeasonsFromRelations(media, graphCache);
    const seasonsOut = [];
    const seenSeasonIds = new Set();
    const seasonHashOwner = new Map();
    for (let sIdx = 0; sIdx < relNodes.length; sIdx++) {
      const sn = relNodes[sIdx];
      const seasonAniId = Number(sn.id) || 0;
      if (!seasonAniId || seenSeasonIds.has(seasonAniId)) continue;
      seenSeasonIds.add(seasonAniId);
      const seasonMalId = Number(sn.idMal || 0) || null;
      const sKey = seasonMalId ? String(seasonMalId) : `al_${seasonAniId}`;
      const sLocalRel = `posters/${sKey}.webp`;
      const sLocalAbs = path.join(ROOT, sLocalRel);
      const sameIdentityAsMain = seasonAniId === anilistId;
      let seasonWinner = null;
      let seasonEncoded = { w: 0, h: 0, lqip: null, bytes: 0 };

      if (sameIdentityAsMain && winner) {
        // Same official media ID = same poster identity, so re-use the exact same file.
        seasonWinner = winner;
        seasonEncoded = encoded;
      } else {
        const seasonUrls = [sn.coverImage?.extraLarge, sn.coverImage?.large].filter(Boolean);
        if (seasonMalId) {
          const jkSeason = await fetchJikanByMalId(seasonMalId).catch(() => null);
          if (jkSeason?.url) seasonUrls.push(jkSeason.url);
        }
        for (const u of [...new Set(seasonUrls)]) {
          const checked = await downloadAndValidate(u, rejectUrls).catch(() => null);
          if (!checked) continue;
          const duplicateOwner = seasonHashOwner.get(checked.sha1);
          if (duplicateOwner && duplicateOwner !== seasonAniId) {
            console.warn(`[season-dup-rejected] ${entry.title} ${sn.title?.english || sn.title?.romaji || seasonAniId} repeats season ${duplicateOwner}`);
            continue;
          }
          // A different season ID must not silently inherit the main poster's bytes.
          if (winner && checked.sha1 === winner.sha1) {
            console.warn(`[season-dup-rejected] ${entry.title} season ${seasonAniId} repeats the main poster image`);
            continue;
          }
          seasonWinner = checked;
          seasonHashOwner.set(checked.sha1, seasonAniId);
          break;
        }
        if (seasonWinner) seasonEncoded = await encodeWebpAndLqip(seasonWinner.buf, sLocalAbs, 80, 460, 650);
        else if (fs.existsSync(sLocalAbs)) fs.unlinkSync(sLocalAbs); // discard any stale/misbound image
      }

      const seasonLocal = sameIdentityAsMain && winner ? localRel : (seasonWinner && fs.existsSync(sLocalAbs) ? sLocalRel : "");
      const seasonUrls = seasonWinner ? [seasonWinner.url] : [];
      const seasonTitle = sn.title?.english || sn.title?.romaji || `Season ${sIdx + 1}`;
      seasonsOut.push({
        idx: seasonsOut.length, name: seasonTitle, fullLabel: seasonTitle,
        anilistId: seasonAniId, malId: seasonMalId,
        format: sn.format || "TV", episodes: Number(sn.episodes) || (sn.format === "MOVIE" ? 1 : 12),
        year: Number(sn.startDate?.year || sn.seasonYear) || null,
        relation: sameIdentityAsMain ? "START HERE" : "SEQUEL",
        local: seasonLocal, urls: seasonUrls,
        w: seasonEncoded.w || 0, h: seasonEncoded.h || 0,
        sha1: seasonWinner?.sha1 || null,
        needsBuild: !seasonLocal,
        sharedWithS1: false,
        posterLock: "exact-anilist-id",
        lockedAnilistId: seasonAniId,
        identityLock: "exact-anilist-id-or-exact-mal-id-crosscheck",
        sourceKind: "anilist-id"
      });
      reportRows.push({
        key: `${sKey}_season_${seasonAniId}`, title: `${entry.title} — ${seasonTitle}`,
        malId: seasonMalId, anilistId: seasonAniId,
        source: seasonWinner ? new URL(seasonWinner.url).hostname : "MISSING",
        confidence: 1, preview: seasonLocal || "", status: seasonLocal ? "OK" : "FAIL",
        note: seasonLocal ? `${seasonEncoded.w}x${seasonEncoded.h}; exact AniList ID` : "No unique official poster passed validation; no fallback image used"
      });
    }

    if (!seasonsOut.length) {
      seasonsOut.push({ idx: 0, name: media.title?.english || media.title?.romaji || entry.title,
        anilistId, malId, format: media.format || "TV", episodes: Number(media.episodes) || 12,
        year: Number(media.startDate?.year || media.seasonYear) || null,
        relation: "START HERE",
        local: winner ? localRel : "", urls: winner ? [winner.url] : [],
        w: encoded.w || 0, h: encoded.h || 0, sha1: winner?.sha1 || null,
        needsBuild: !winner, sharedWithS1: false,
        posterLock: "exact-anilist-id", lockedAnilistId: anilistId, identityLock: "exact-anilist-id-or-exact-mal-id-crosscheck", sourceKind: "anilist-id" });
    }

    const mainReady = Boolean(winner && localRel && fs.existsSync(localAbs));
    newEntries[stableKey] = {
      title: entry.title, normTitle: normalizeTitle(entry.title), alias: entry.alias || "",
      category: entry.category || "action", anilistId, malId,
      color: media.coverImage?.color || entry.color || "#e11d48",
      needsBuild: !mainReady, poster: {
        local: mainReady ? localRel : "", urls: winner ? [winner.url] : [],
        w: encoded.w || 0, h: encoded.h || 0, sha1: winner?.sha1 || null, lqip: encoded.lqip || null
      }, seasons: seasonsOut
    };
    reportRows.push({ key: stableKey, title: entry.title, malId, anilistId,
      source: winner ? new URL(winner.url).hostname : "MISSING", confidence: 1,
      preview: mainReady ? localRel : (winner?.url || ""), status: mainReady ? "OK" : "FAIL",
      note: mainReady ? `${encoded.w}x${encoded.h}; exact AniList ID` : "No exact-ID poster passed validation" });
  }

  const manifestSeasonTarget = Object.values(manifest.entries || {}).reduce((n, entry) => n + (entry.seasons?.length || 0), 0);
  const expectedSeasonCount = Number(process.env.EXPECTED_SEASON_COUNT || manifestSeasonTarget);
  const generatedSeasonCount = Object.values(newEntries).reduce((n, e) => n + (e.seasons?.length || 0), 0);
  if (expectedSeasonCount > 0 && generatedSeasonCount !== expectedSeasonCount) {
    throw new Error(`LOCKED CATALOG COUNT MISMATCH: expected ${expectedSeasonCount} season rows, AniList relation walk returned ${generatedSeasonCount}. Existing locked manifest was not replaced; review the report before changing the target.`);
  }

  // Size budget check (<= 25 MB): re-compress at lower WebP quality if exceeded
  const webpFiles = fs.readdirSync(POSTERS_DIR).filter((f) => f.endsWith(".webp"));
  let totalBytes = webpFiles.reduce((acc, f) => acc + fs.statSync(path.join(POSTERS_DIR, f)).size, 0);
  if (sharp && totalBytes > MAX_TOTAL_BYTES) {
    console.warn(`[budget] posters/ is ${(totalBytes / 1048576).toFixed(1)} MB (> 25 MB). Re-encoding at q=66, max 380x540...`);
    for (const f of webpFiles) {
      const full = path.join(POSTERS_DIR, f);
      const b = fs.readFileSync(full);
      const shrunk = await sharp(b).resize(380, 540, { fit: "inside", withoutEnlargement: true }).webp({ quality: 66 }).toBuffer();
      fs.writeFileSync(full, shrunk);
    }
    totalBytes = webpFiles.reduce((acc, f) => acc + fs.statSync(path.join(POSTERS_DIR, f)).size, 0);
  }
  const budgetOk = totalBytes <= MAX_TOTAL_BYTES;
  if (!budgetOk) {
    console.error(`[BLOCKED] Poster package still exceeds ${MAX_TOTAL_BYTES / 1048576} MB after compression: ${(totalBytes / 1048576).toFixed(2)} MB`);
    process.exitCode = 1;
  }

  // Sync the generated images + manifest into Android WebView assets. Gradle packages this directory.
  const androidPublicDir = path.join(ROOT, "android", "app", "src", "main", "assets", "public");
  if (fs.existsSync(androidPublicDir)) {
    const androidPostersDir = path.join(androidPublicDir, "posters");
    fs.mkdirSync(androidPostersDir, { recursive: true });
    for (const oldFile of fs.readdirSync(androidPostersDir).filter((f) => f.toLowerCase().endsWith(".webp"))) {
      fs.unlinkSync(path.join(androidPostersDir, oldFile));
    }
    for (const file of fs.readdirSync(POSTERS_DIR).filter((f) => f.toLowerCase().endsWith(".webp"))) {
      fs.copyFileSync(path.join(POSTERS_DIR, file), path.join(androidPostersDir, file));
    }
    console.log(`[android-assets] Synced ${fs.readdirSync(androidPostersDir).filter((f) => f.toLowerCase().endsWith(".webp")).length} WebP files`);
  }

  const allEntries = Object.values(newEntries);
  const allLocalAssetsBuilt = budgetOk && allEntries.length > 0 && allEntries.every((entry) =>
    Boolean(entry.poster?.local && fs.existsSync(path.join(ROOT, entry.poster.local))) &&
    Array.isArray(entry.seasons) && entry.seasons.length > 0 && entry.seasons.every((season) =>
      Boolean(season.local && fs.existsSync(path.join(ROOT, season.local)))
    )
  );
  const nextManifest = {
    schema: 1,
    version: "147.2",
    generatedAt: new Date().toISOString(),
    builtLocalAssets: allLocalAssetsBuilt,
    strictPosterLock: true,
    identityLock: "exact-anilist-id-or-exact-mal-id-crosscheck",
    seasonOrderLock: true,
    entryCount: Object.keys(newEntries).length,
    seasonRowCount: generatedSeasonCount,
    allowHosts: Array.from(ALLOW_HOSTS),
    entries: newEntries
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(nextManifest, null, 2));
  if (fs.existsSync(androidPublicDir)) {
    fs.copyFileSync(MANIFEST_PATH, path.join(androidPublicDir, "posters.manifest.json"));
  }
  fs.writeFileSync(OVERRIDES_PATH, JSON.stringify({ _instructions: overridesWrap._instructions, overrides }, null, 2));
  fs.writeFileSync(REPORT_PATH, generateReportHtml(reportRows));
  inlineManifestIntoIndexHtml(nextManifest);

  const failCount = reportRows.filter((r) => r.status === "FAIL").length;
  const seasonCount = Object.values(newEntries).reduce((n, e) => n + (e.seasons?.length || 0), 0);
  console.log(`\n[DONE] Built ${Object.keys(newEntries).length} entries / ${seasonCount} season records | Local WebPs: ${webpFiles.length} (${(totalBytes / 1048576).toFixed(2)} MB) | Missing/Review: ${failCount}`);
  if (!allLocalAssetsBuilt) console.error("[BLOCKED] Some main/season assets are missing. App will show a labelled placeholder instead of borrowing another poster.");
  console.log(`[DONE] Open poster_report.html to visually review all posters, then run: node tools/verify-posters.mjs`);
  if (failCount > 0 || !allLocalAssetsBuilt) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
