#!/usr/bin/env node
/**
 * Build the AnyRoR backfill worklist: which surveys still need an Integrated record
 * or a VF-7/12 set, and the exact `<option value>` needed to select each one.
 *
 * Why the option value matters: AnyRoR's survey dropdown carries values like
 * "226/p૧ ~~ " — Gujarati digits, the "~~" marker, and a TRAILING SPACE. selectOption
 * needs that string verbatim, so it is carried here rather than reconstructed.
 * (This is the same reason `survey_alias` exists in the synced schema.)
 *
 * Matching is by the CURRENT surveyToken() on both sides, never by raw string equality:
 * the corpus directory tokens were rebuilt with it, and the catalog's `normalized` field
 * predates it.
 *
 *   node packages/sync/build-worklist.mjs            # report only
 *   node packages/sync/build-worklist.mjs --write    # also write the worklist JSON
 */

import fs from "node:fs";
import path from "node:path";
import { surveyToken } from "../core/identity.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const CORPUS = path.join(ROOT, "corpus");
const OUT = path.join(ROOT, "data/catalog/backfill-worklist.json");
const WRITE = process.argv.includes("--write");

/** Village dropdown catalogs we hold. Only Bharoda has been captured so far. */
const CATALOGS = {
  Bharoda: path.join(ROOT, "data/catalog/survey-catalog.json"),
};

function surveyLeaves() {
  const out = [];
  const walk = (dir, parts) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const next = [...parts, e.name];
      if (next.length === 4) {
        const files = [];
        const collect = (d) => {
          for (const f of fs.readdirSync(d, { withFileTypes: true })) {
            if (f.isDirectory()) collect(path.join(d, f.name));
            else files.push(f.name);
          }
        };
        collect(path.join(dir, e.name));
        out.push({ district: next[0], taluka: next[1], village: next[2], token: next[3], files });
      } else if (next.length < 4) {
        walk(path.join(dir, e.name), next);
      }
    }
  };
  walk(CORPUS, []);
  return out.filter((s) => !s.district.startsWith("_"));
}

const has = (files, kind) =>
  ({
    INTEGRATED: files.some((f) => f.startsWith("anyror_") && f.endsWith(".json")),
    VF712: files.some((f) => f.startsWith("vf712_") && f.endsWith(".json")),
    IRCMS: files.includes("_summary.json"),
  })[kind];

function main() {
  const leaves = surveyLeaves();

  // token -> exact dropdown value, per village
  const byVillage = {};
  for (const [village, file] of Object.entries(CATALOGS)) {
    if (!fs.existsSync(file)) continue;
    const cat = JSON.parse(fs.readFileSync(file, "utf8"));
    const m = new Map();
    for (const r of cat.rows) m.set(surveyToken(r.normalized), r.value);
    byVillage[village] = m;
    console.log(`catalog ${village}: ${cat.rows.length} dropdown options`);
  }
  console.log();

  const work = [];
  const noCatalog = [];
  const notInCatalog = [];

  for (const s of leaves) {
    const need = [];
    if (!has(s.files, "INTEGRATED")) need.push("INTEGRATED");
    if (!has(s.files, "VF712")) need.push("VF712");
    if (need.length === 0) continue;

    const cat = byVillage[s.village];
    if (!cat) { noCatalog.push(s); continue; }
    const value = cat.get(s.token);
    if (!value) { notInCatalog.push(s); continue; }

    work.push({
      district: s.district, taluka: s.taluka, village: s.village,
      token: s.token, value, need,
    });
  }

  const n = (k) => work.filter((w) => w.need.includes(k)).length;
  console.log(`survey directories        : ${leaves.length}`);
  console.log(`already complete          : ${leaves.length - work.length - noCatalog.length - notInCatalog.length}`);
  console.log(`WORKLIST                  : ${work.length}`);
  console.log(`    need INTEGRATED       : ${n("INTEGRATED")}`);
  console.log(`    need VF712            : ${n("VF712")}`);
  console.log();
  console.log(`no dropdown catalog held  : ${noCatalog.length}  (${[...new Set(noCatalog.map((s) => `${s.village}`))].join(", ") || "—"})`);
  console.log(`in corpus, NOT in catalog : ${notInCatalog.length}  ${notInCatalog.map((s) => s.token).slice(0, 12).join(", ")}`);

  if (WRITE) {
    fs.writeFileSync(OUT, JSON.stringify(work, null, 2));
    console.log(`\nwrote ${path.relative(ROOT, OUT)} (${work.length} entries)`);
  } else {
    console.log("\nreport only — re-run with --write to emit the worklist");
  }
}

main();
