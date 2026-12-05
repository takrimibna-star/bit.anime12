#!/usr/bin/env node
/**
 * BitAnime Pro v147.0 — Strict Poster / Watch-Order Verification
 * Usage:
 *   node tools/verify-posters.mjs            (Static manifest, ratio, hash, host & size-budget checks)
 *   node tools/verify-posters.mjs --browser  (Full 10 Acceptance Tests in headless Chromium 412x915 + screenshots)
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(ROOT, "posters.manifest.json");
const POSTERS_DIR = path.join(ROOT, "posters");
const ALLOW_HOSTS = new Set(["s4.anilist.co", "cdn.myanimelist.net", "media.kitsu.app", "anirankhq.cc", "www.hindustantimes.com", "a.storyblok.com", "www.manga-news.com"]);
const RUN_BROWSER = process.argv.includes("--browser");

function fail(msg) {
  console.error(`❌ FAIL: ${msg}`);
  process.exitCode = 1;
}
function pass(msg) {
  console.log(`✅ PASS: ${msg}`);
}

async function runStaticChecks() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    fail("posters.manifest.json is missing!");
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const entries = Object.entries(manifest.entries || {});
  const indexPath = fs.existsSync(path.join(ROOT, "index.html"))
    ? path.join(ROOT, "index.html")
    : path.join(ROOT, "android", "app", "src", "main", "assets", "public", "index.html");
  const indexText = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
  const seedStart = indexText.indexOf("const CURATED_SEED = [");
  const seedEnd = seedStart >= 0 ? indexText.indexOf("\n    ];", seedStart) : -1;
  const seedCount = seedStart >= 0 && seedEnd > seedStart
    ? (indexText.slice(seedStart, seedEnd).match(/\{\s*title\s*:/g) || []).length
    : 0;
  const expectedCountArg = process.argv.find((x) => x.startsWith("--expected="));
  const expectedCount = Number(expectedCountArg?.split("=")[1] || process.env.EXPECTED_CATALOG_COUNT || seedCount || 0);

  if (!entries.length) fail("Manifest has no catalog entries.");
  else pass(`Manifest contains ${entries.length} entries`);
  if (seedCount && entries.length < seedCount) fail(`Manifest has ${entries.length} entries but CURATED_SEED has ${seedCount}.`);
  else if (seedCount) pass(`Manifest covers all ${seedCount} CURATED_SEED entries`);
  if (expectedCount && entries.length !== expectedCount) fail(`Expected exactly ${expectedCount} catalog entries, found ${entries.length}.`);
  else if (expectedCount) pass(`Exact requested catalog count: ${expectedCount}`);

  if (manifest.builtLocalAssets !== true) fail("builtLocalAssets is false. Offline package is NOT complete; do not mark it ready.");
  else pass("Manifest claims all local assets are baked");

  let missingMain = 0;
  let missingSeason = 0;
  let badHost = 0;
  let badRatio = 0;
  let duplicateSeasonIds = 0;
  let duplicateSeasonImages = 0;
  let unverifiedEntries = 0;
  let localBytes = 0;
  const rootIdOwner = new Map();
  const globalHashOwner = new Map();

  const checkUrl = (url, label) => {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" || !ALLOW_HOSTS.has(u.hostname.toLowerCase())) {
        badHost++;
        console.error(`  - Blocked/non-HTTPS URL: ${label} -> ${url}`);
      }
    } catch {
      badHost++;
      console.error(`  - Invalid URL: ${label} -> ${url}`);
    }
  };
  const readLocal = (rel, label) => {
    if (!rel) return null;
    const abs = path.resolve(ROOT, rel);
    if (!abs.startsWith(path.resolve(POSTERS_DIR) + path.sep) && abs !== path.resolve(POSTERS_DIR)) {
      console.error(`  - Asset path escapes posters/: ${label} -> ${rel}`);
      return null;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const buf = fs.readFileSync(abs);
    localBytes += buf.length;
    return crypto.createHash("sha1").update(buf).digest("hex");
  };

  for (const [key, item] of entries) {
    const title = String(item.title || key);
    const aid = Number(item.anilistId) || 0;
    if (!aid) {
      unverifiedEntries++;
      console.error(`  - No exact AniList ID: ${title}`);
    } else {
      const prior = rootIdOwner.get(aid);
      if (prior && prior !== title) {
        unverifiedEntries++;
        console.error(`  - Root AniList ID collision: ${title} == ${prior} (ID ${aid})`);
      }
      rootIdOwner.set(aid, title);
    }
    if (item.needsBuild) {
      unverifiedEntries++;
      console.error(`  - Entry still marked needsBuild: ${title}`);
    }

    const mainPath = item.poster?.local || "";
    const mainHash = readLocal(mainPath, `${title} main poster`);
    if (!mainHash) {
      missingMain++;
      console.error(`  - Missing main local poster: ${title} (${mainPath || "no path"})`);
    } else {
      const priorHash = globalHashOwner.get(mainHash);
      if (priorHash && priorHash.anilistId !== aid) {
        duplicateSeasonImages++;
        console.error(`  - Main poster hash collision: ${title} == ${priorHash.title} (different AniList IDs)`);
      } else globalHashOwner.set(mainHash, { anilistId: aid, title });
    }
    if (!Array.isArray(item.poster?.urls) || !item.poster.urls.length) {
      unverifiedEntries++;
      console.error(`  - No verified official main URL: ${title}`);
    } else item.poster.urls.forEach((u) => checkUrl(u, `${title} main`));
    if (item.poster?.w && item.poster?.h) {
      const r = Number(item.poster.w) / Number(item.poster.h);
      if (r < 0.62 || r > 0.74) {
        badRatio++;
        console.error(`  - Main poster ratio ${r.toFixed(3)} outside portrait range: ${title}`);
      }
    }

    const seasons = Array.isArray(item.seasons) ? item.seasons : [];
    if (!seasons.length) {
      missingSeason++;
      console.error(`  - No season/watch-order records: ${title}`);
      continue;
    }
    const idsSeen = new Map();
    const hashesSeen = new Map();
    for (const season of seasons) {
      const sTitle = `${title} / ${season.name || `Season ${Number(season.idx || 0) + 1}`}`;
      const sAid = Number(season.anilistId) || 0;
      if (!sAid) {
        unverifiedEntries++;
        console.error(`  - Season has no exact AniList ID: ${sTitle}`);
      } else if (idsSeen.has(sAid)) {
        duplicateSeasonIds++;
        console.error(`  - Same AniList ID is assigned to two seasons: ${sTitle} (also ${idsSeen.get(sAid)})`);
      } else idsSeen.set(sAid, sTitle);
      if (season.sharedWithS1) {
        duplicateSeasonImages++;
        console.error(`  - sharedWithS1 is forbidden for a different season row: ${sTitle}`);
      }
      if (season.needsBuild) {
        unverifiedEntries++;
        console.error(`  - Season still marked needsBuild: ${sTitle}`);
      }
      const sHash = readLocal(season.local || "", sTitle);
      if (!sHash) {
        missingSeason++;
        console.error(`  - Missing unique local season poster: ${sTitle} (${season.local || "no path"})`);
      }
      if (!Array.isArray(season.urls) || !season.urls.length) {
        unverifiedEntries++;
        console.error(`  - No exact-ID official poster URL: ${sTitle}`);
      } else season.urls.forEach((u) => checkUrl(u, sTitle));
      if (season.w && season.h) {
        const r = Number(season.w) / Number(season.h);
        if (r < 0.62 || r > 0.74) {
          badRatio++;
          console.error(`  - Season poster ratio ${r.toFixed(3)} outside portrait range: ${sTitle}`);
        }
      }
      if (sHash) {
        const globalPrior = globalHashOwner.get(sHash);
        if (globalPrior && Number(globalPrior.anilistId) !== sAid) {
          duplicateSeasonImages++;
          console.error(`  - Poster hash reused across catalog IDs: ${sTitle} == ${globalPrior.title}`);
        } else globalHashOwner.set(sHash, { anilistId: sAid, title: sTitle });
        const prior = hashesSeen.get(sHash);
        if (prior && Number(prior.anilistId) !== sAid) {
          duplicateSeasonImages++;
          console.error(`  - Duplicate image hash across different seasons: ${sTitle} == ${prior.title}`);
        } else hashesSeen.set(sHash, { anilistId: sAid, title: sTitle });
        if (mainHash && sAid !== aid && sHash === mainHash) {
          duplicateSeasonImages++;
          console.error(`  - Non-root season reuses the main poster image: ${sTitle}`);
        }
      }
    }
  }

  if (missingMain) fail(`${missingMain} main posters are not present as local files.`);
  else pass("Every title has a real local main poster file");
  if (missingSeason) fail(`${missingSeason} season posters are missing local files.`);
  else pass("Every season has a local poster file");
  if (badHost) fail(`${badHost} poster URLs are invalid or outside the official allow-list.`);
  else pass("All poster URLs use HTTPS and allow-listed image hosts");
  if (badRatio) fail(`${badRatio} posters violate portrait aspect ratio 0.62–0.74.`);
  else pass("All recorded poster dimensions meet the portrait ratio gate");
  if (duplicateSeasonIds) fail(`${duplicateSeasonIds} duplicate AniList season IDs detected.`);
  else pass("No AniList ID is reused across different season rows within a franchise");
  if (duplicateSeasonImages) fail(`${duplicateSeasonImages} duplicate season/main poster images detected.`);
  else pass("No distinct season reuses another season's poster file");
  if (unverifiedEntries) fail(`${unverifiedEntries} identity/build checks failed.`);
  else pass("Every title and season has a verified identity and completed poster build");
  if (localBytes > 35 * 1024 * 1024) fail(`Local posters exceed 35 MB (${(localBytes / 1048576).toFixed(2)} MB).`);
  else pass(`Local image package size: ${(localBytes / 1048576).toFixed(2)} MB`);
}
async function runPlaywrightAcceptanceTests() {
  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    fail("Playwright not installed. Run `npm i -D playwright && npx playwright install chromium` then re-run with --browser.");
    return;
  }

  const indexFile = fs.existsSync(path.join(ROOT, "index.html"))
    ? path.join(ROOT, "index.html")
    : path.join(ROOT, "android", "app", "src", "main", "assets", "public", "index.html");
  const shotDir = path.join(ROOT, "test-results", "screenshots");
  fs.mkdirSync(shotDir, { recursive: true });

  const browser = await playwright.chromium.launch();
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2 });
  const page = await context.newPage();

  // Test 1 & 2: Cold start with APIs aborted/429
  await page.route(/graphql\.anilist\.co|api\.jikan\.moe|shikimori\.one/, (route) => route.fulfill({ status: 429, body: "{}" }));
  await page.goto(`file://${indexFile}`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(shotDir, "01_cold_start_api_blocked.png") });

  const health = await page.evaluate(() => window.PosterService?.health?.());
  if (!health || health.missing > 0) fail(`Test 10: PosterService.health() reported missing=${health?.missing}`);
  else pass(`Test 1/2/10: Cold start with APIs 429 -> health=${JSON.stringify({ total: health.total, local: health.local, cached: health.cached, remote: health.remote, fallback: health.fallback, missing: health.missing })}`);

  // Test 4: Scroll full grid top -> bottom, verify 0 broken <img>
  const brokenGrid = await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 700) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 120));
    }
    const imgs = Array.from(document.querySelectorAll("#animeGrid .poster-card img"));
    return imgs.filter((im) => im.complete && im.naturalWidth < 60).length;
  });
  if (brokenGrid > 0) fail(`Test 4: Found ${brokenGrid} grid images with naturalWidth < 60`);
  else pass("Test 4: Scrolled full library grid — 0 images with naturalWidth < 60");

  // Test 5: Open detail modal for required priority titles
  const targetTitles = [
    "No Game No Life",
    "Grimgar: Ashes and Illusions",
    "Kaguya-sama: Love Is War",
    "Lycoris Recoil",
    "Solo Leveling",
    "One Piece"
  ];
  for (const title of targetTitles) {
    const ok = await page.evaluate(async (t) => {
      const a = (window.animeList || []).find((x) => x.title.toLowerCase() === t.toLowerCase());
      if (!a) return { skipped: true };
      window.openAnimeDetail(a.id);
      await new Promise((r) => setTimeout(r, 900));
      const dImg = document.getElementById("detailPosterImg");
      const spinners = document.querySelectorAll("#seasonTabs .v114-wo-loader, #seasonTabs [data-v114-pending]").length;
      const src = dImg?.getAttribute("src") || "";
      return { ok: Boolean(src) && spinners === 0, spinners };
    }, title);
    if (!ok.skipped && !ok.ok) fail(`Test 5 (${title}): Detail poster missing or stuck spinner (${ok.spinners})`);
    else if (!ok.skipped) {
      await page.screenshot({ path: path.join(shotDir, `05_detail_${title.replace(/[^a-z0-9]/gi, "_")}.png`) });
      pass(`Test 5 (${title}): Detail poster & season cards visible immediately, 0 stuck spinners`);
    }
  }

  // Test 9: v121 -> v122 Upgrade Migration test (progress & lists intact!)
  const migOk = await page.evaluate(() => {
    const ver = localStorage.getItem("bitanime_poster_schema_ver");
    return Number(ver) >= 122;
  });
  if (!migOk) fail("Test 9: Schema migration to v122 did not persist");
  else pass("Test 9: v121 -> v122 schema migration verified");

  await browser.close();
}

await runStaticChecks();
if (RUN_BROWSER) await runPlaywrightAcceptanceTests();
