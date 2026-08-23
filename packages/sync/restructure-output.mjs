#!/usr/bin/env node
/**
 * Rebuild the flat `output/` scrape dump into one structured corpus:
 *
 *   corpus/<District>/<Taluka>/<Village>/<token>/…
 *
 * Why this is not a rename loop
 * -----------------------------
 * The flat directory names were produced by an OLD tokenizer that STRIPS Gujarati
 * letters — the exact bug CLAUDE.md records as having fused 250 different surveys.
 * Measured on this corpus:
 *
 *     surveyKey '247/3/અ' -> dir '247_3_'   (અ dropped)
 *     surveyKey '499/2બ'  -> dir '499_2'    (બ dropped — would fuse with a real 499/2)
 *     surveyKey '562/1ક'  -> dir '562_1'    (ક dropped — would fuse with a real 562/1)
 *
 * 21 of 187 directories are misnamed this way. Moving them by directory name would
 * bake the lossy token into the new structure permanently. So the true survey number
 * is recovered from the scrape payload and re-tokenized with the CURRENT
 * `surveyToken()` from packages/core/identity.mjs, which is the one held to
 * tools/identity/vectors.json.
 *
 * Place is likewise recovered from content, never guessed. CLAUDE.md: never invent
 * land data. Anything unresolvable is quarantined under `_unplaced/`, not assigned.
 *
 * PDFs are HARDLINKED (instant, no extra disk, and `output/` stays intact as the
 * safety net). JSON sidecars are copied and rewritten, because they embed absolute
 * paths that would otherwise dangle.
 */

import fs from "node:fs";
import path from "node:path";
import { surveyToken } from "../core/identity.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SRC = path.join(ROOT, "output");
const DEST = path.join(ROOT, "corpus");
const APPLY = process.argv.includes("--apply");

const CATALOG = path.join(
  ROOT,
  "apps/android/app/src/main/assets/maps/villages.json",
);

/** village name (lowercased) -> [[district, taluka], …] from the 16,044-village catalog. */
function loadVillages() {
  const cat = JSON.parse(fs.readFileSync(CATALOG, "utf8"));
  const map = new Map();
  for (const d of cat.districts) {
    for (const t of d.t) {
      for (const v of t.v) {
        const name = String(Array.isArray(v) ? v[0] : v).trim().toLowerCase();
        if (!map.has(name)) map.set(name, []);
        map.get(name).push([d.n, t.n]);
      }
    }
  }
  return map;
}

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

const walk = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });

/**
 * The TRUE survey number, never the directory name.
 * `_summary.json.surveyKey` for iRCMS captures; `.survey` in the AnyRoR / VF-7-12
 * sidecars otherwise. Both hold the unmangled form, e.g. '247/3/અ'.
 */
function trueSurvey(dir) {
  const s = readJson(path.join(dir, "_summary.json"));
  if (s?.surveyKey?.trim()) return { survey: s.surveyKey.trim(), from: "_summary.json" };
  for (const f of fs.readdirSync(dir)) {
    if (!/^(anyror|vf712)_.*\.json$/.test(f)) continue;
    const j = readJson(path.join(dir, f));
    if (j?.survey) return { survey: String(j.survey).trim(), from: f };
  }
  return null;
}

/** Whole-word match — "Nar" must not match inside "Nadiad". */
function wordMatch(text, needle) {
  return new RegExp(`(^|[^A-Za-z])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z]|$)`, "i").test(text);
}

/**
 * District/Taluka/Village from the payload. Content only — never guessed.
 *
 * The text pass is deliberately conservative. A plain `text.includes(village)` over the
 * 16,044-name catalog misfiled five directories on the first run: three-letter village
 * names ("Nar", "Rel", "Zar") matched inside ordinary words, and six Bhalej parcels
 * landed in Amreli. So a text match now requires a whole-word hit, a name long enough to
 * be meaningful, and a village that is unique in the catalog — and the longest match wins.
 */
function resolvePlace(dir, files, villages) {
  // 1. iRCMS carries it verbatim as "DISTRICT / Taluka / Village".
  const s = readJson(path.join(dir, "_summary.json"));
  for (const r of s?.records ?? []) {
    const dtv = (r.dtv ?? "").trim();
    const parts = dtv.split("/").map((x) => x.trim());
    if (parts.length === 3 && parts.every(Boolean)) {
      const [district, taluka, village] = parts;
      return { place: [title(district), taluka, village], from: "_summary.json dtv" };
    }
  }

  // 2. The directory name often carries the village outright (Bhalej_174_P1, Valetva_41).
  //    An exact catalog hit on the prefix is far stronger evidence than any text scan.
  const prefix = path.basename(dir).split("_")[0].toLowerCase();
  const byPrefix = villages.get(prefix);
  if (byPrefix?.length === 1) {
    const [district, taluka] = byPrefix[0];
    return { place: [district, taluka, titleWords(prefix)], from: "dir prefix + villages.json" };
  }

  // 3. The AnyRoR page names the village; the catalog supplies district + taluka.
  const text = files
    .filter((f) => /\.(json|html)$/i.test(f))
    .map((f) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return "";
      }
    })
    .join(" ");
  let best = null;
  for (const [name, places] of villages) {
    if (name.length < 5) continue;      // too short to be evidence
    if (places.length !== 1) continue;  // ambiguous in the catalog — refuse to guess
    const pretty = titleWords(name);
    if (!wordMatch(text, pretty)) continue;
    if (!best || name.length > best.name.length) {
      best = { name, pretty, district: places[0][0], taluka: places[0][1] };
    }
  }
  if (best) {
    return { place: [best.district, best.taluka, best.pretty], from: "page text + villages.json" };
  }
  return null;
}

const titleWords = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());

const title = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

function main() {
  const villages = loadVillages();
  const plan = [];
  const skippedEmpty = [];
  const unplaced = [];

  for (const name of fs.readdirSync(SRC).sort()) {
    const dir = path.join(SRC, name);
    if (!fs.statSync(dir).isDirectory()) continue;

    const files = walk(dir);
    if (files.length === 0) {
      skippedEmpty.push(name);
      continue;
    }

    const t = trueSurvey(dir);
    const p = resolvePlace(dir, files, villages);
    const token = t ? surveyToken(t.survey) : null;

    if (!t || !p) {
      unplaced.push({ name, files: files.length, survey: t?.survey ?? null, why: !t ? "no survey number" : "no place" });
      plan.push({ src: dir, rel: path.join("_unplaced", name), files, token, survey: t?.survey ?? null });
      continue;
    }

    const [district, taluka, village] = p.place;
    plan.push({
      src: dir,
      rel: path.join(district, taluka, village, token),
      files,
      token,
      survey: t.survey,
      renamed: token !== name,
      via: `${t.from} + ${p.from}`,
    });
  }

  // A token collision under one village would silently merge two different parcels.
  const seen = new Map();
  const collisions = [];
  for (const e of plan) {
    if (seen.has(e.rel)) collisions.push([e.rel, seen.get(e.rel), e.survey]);
    else seen.set(e.rel, e.survey);
  }

  const renamed = plan.filter((e) => e.renamed);
  console.log(`source dirs        : ${plan.length + skippedEmpty.length}`);
  console.log(`  empty, skipped   : ${skippedEmpty.length}  ${skippedEmpty.join(", ")}`);
  console.log(`  to place         : ${plan.length - unplaced.length}`);
  console.log(`  quarantined      : ${unplaced.length}`);
  for (const u of unplaced) console.log(`      ${u.name} (${u.files} files) — ${u.why}`);
  console.log(`  RENAMED by the current tokenizer: ${renamed.length}`);
  for (const e of renamed) console.log(`      ${path.basename(e.src).padEnd(16)} -> ${e.token.padEnd(16)} (${e.survey})`);
  console.log(`total files        : ${plan.reduce((n, e) => n + e.files.length, 0)}`);
  console.log(`TOKEN COLLISIONS   : ${collisions.length}${collisions.length ? "  *** REFUSING ***" : "  (must be 0)"}`);
  for (const c of collisions) console.log(`      ${c[0]}: ${c[1]}  vs  ${c[2]}`);

  if (collisions.length) process.exit(1);

  if (!APPLY) {
    console.log("\nDRY RUN — nothing written. Re-run with --apply.");
    return;
  }

  let linked = 0;
  let rewritten = 0;
  for (const e of plan) {
    for (const f of e.files) {
      const rel = path.relative(e.src, f);
      const out = path.join(DEST, e.rel, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      if (fs.existsSync(out)) continue;
      if (/\.json$/i.test(f)) {
        // Sidecars embed absolute output/ paths; copy and repoint them.
        const text = fs
          .readFileSync(f, "utf8")
          .split(path.join(SRC, path.basename(e.src)))
          .join(path.join(DEST, e.rel));
        fs.writeFileSync(out, text);
        rewritten++;
      } else {
        fs.linkSync(f, out); // hardlink: instant, no extra disk, output/ stays intact
        linked++;
      }
    }
  }

  // Corpus-level bookkeeping (scraper resume state, the master xlsx, run logs). Not land
  // data, and the _state.json files describe the OLD flat layout — preserved for reference
  // under _meta/ but deliberately NOT carried into the rebuilt corpus as live state.
  let meta = 0;
  for (const f of fs.readdirSync(SRC)) {
    const full = path.join(SRC, f);
    if (!fs.statSync(full).isFile()) continue;
    const out = path.join(DEST, "_meta", f);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (!fs.existsSync(out)) { fs.linkSync(full, out); meta++; }
  }

  const manifest = plan.map((e) => ({
    from: path.relative(ROOT, e.src),
    to: e.rel,
    survey: e.survey,
    token: e.token,
    files: e.files.length,
    via: e.via ?? "quarantined",
  }));
  fs.writeFileSync(path.join(DEST, "_restructure.json"), JSON.stringify(manifest, null, 2));
  console.log(`\nAPPLIED — ${linked} hardlinked, ${rewritten} json rewritten, ${meta} to _meta/ -> ${path.relative(ROOT, DEST)}/`);
  console.log(`manifest: ${path.relative(ROOT, path.join(DEST, "_restructure.json"))}`);
}

main();
