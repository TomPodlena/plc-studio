#!/usr/bin/env node
/**
 * PLCdesk — výstup „Valeo LAD“ (ladder L5X podle Valeo PRCNVN01001 D) z uloženého projektu.
 *
 *   node scripts/valeo_lad.mjs <projekt.plcstudio.json> [--out DIR] [--opts volby.json] [--name SOUBOR.L5X]
 *
 * Volby = JSON `ValeoLadOptions` (packages/core/src/valeo_lad.ts; prefix, stationName, devEn…).
 * Zapíše L5X, Valeo_IO_Aliases.csv, Valeo_Lint.txt a README_Valeo.txt; vypíše počty a lint.
 * Návratový kód 1 = lint našel chybu (error). Dokumentace: docs/valeo-lad.md.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await import(pathToFileURL(path.join(here, "..", "packages", "core", "dist", "index.js")).href);

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
if (!file) {
  console.error("usage: node scripts/valeo_lad.mjs <project.plcstudio.json> [--out DIR] [--opts options.json] [--name FILE.L5X]");
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const prj = Object.assign(core.blankProject(), raw.prj || raw);
const opts = arg("--opts") ? JSON.parse(fs.readFileSync(arg("--opts"), "utf8")) : {};
const name = arg("--name") || "PLCdesk_Valeo.L5X";
const { files, model, lint } = core.valeoLadFiles(prj, opts, name);
const out = arg("--out");
if (out) {
  fs.mkdirSync(out, { recursive: true });
  for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(out, k), v);
}
const s = core.valeoStats(model, lint);
console.log("programs " + s.programs + ", routines " + s.routines + ", rungs " + s.rungs + ", tags " + s.tags + " (I/O aliases " + s.aliases + "), data types " + s.udts);
console.log("lint: errors " + s.lint.error + ", warnings " + s.lint.warn + ", TODO " + s.lint.info);
for (const f of lint.filter((x) => x.level !== "info")) console.log("  " + f.level + " " + f.rule + " " + f.where + "  " + f.text);
if (out) console.log("written to " + path.resolve(out) + ": " + Object.keys(files).join(", "));
process.exit(s.lint.error ? 1 : 0);
