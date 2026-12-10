#!/usr/bin/env node
// eval/lib/leak.mjs — 3-gram 泄露检查
// 口径写死（见 dialogues/2026-12-09-memory-v2/landing/01-p0-eval.md §3.4）：
//   jaccard ≥ 0.20（主口径）| coverMin ≥ 0.50（辅）| longestRun ≥ 8（硬闸）
// 用法：
//   node eval/lib/leak.mjs --gold eval/data/gold.jsonl [--db <snapshot.db>] [--max 0.2] [--fail-over 0] [--backfill]
// --backfill 时把 {jaccard, coverMin, longestRun} 回填进 each row 的 leak 字段并重写文件。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = dirname(HERE);
const STRIP_RE = /[\s\p{P}\p{S}]/gu;

function normalizeText(text) {
  return String(text ?? "").toLowerCase().replace(STRIP_RE, "");
}

function toGrams(normalized, n) {
  const gramSet = new Set();
  for (let i = 0; i + n <= normalized.length; i += 1) gramSet.add(normalized.slice(i, i + n));
  return gramSet;
}

function countShared(left, right) {
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared;
}

function ratios(left, right) {
  const shared = countShared(left, right);
  const union = left.size + right.size - shared;
  return {
    shared,
    jaccard: union === 0 ? 0 : shared / union,
    coverMin: shared / Math.max(1, Math.min(left.size, right.size)),
  };
}

function longestCommonRun(a, b) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  let best = 0;
  for (let i = 0; i < x.length; i += 1) {
    for (let j = 0; j < y.length; j += 1) {
      let k = 0;
      while (i + k < x.length && j + k < y.length && x[i + k] === y[j + k]) k += 1;
      if (k > best) best = k;
    }
  }
  return best;
}

export function leakOf(query, value) {
  const queryGrams = toGrams(normalizeText(query), 3);
  const valueGrams = toGrams(normalizeText(value), 3);
  const { jaccard, coverMin } = ratios(queryGrams, valueGrams);
  return { jaccard, coverMin, longestRun: longestCommonRun(query, value) };
}

export function isLeak(measure) {
  return measure.jaccard >= 0.2 || measure.coverMin >= 0.5 || measure.longestRun >= 8;
}

function parseArgs(argv) {
  const args = { gold: join(EVAL_DIR, "data", "gold.jsonl"), db: null, max: 0.2, failOver: 0, backfill: false };
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === "--gold") { args.gold = next; i += 1; }
    else if (key === "--db") { args.db = next; i += 1; }
    else if (key === "--max") { args.max = Number(next); i += 1; }
    else if (key === "--fail-over") { args.failOver = Number(next); i += 1; }
    else if (key === "--backfill") { args.backfill = true; }
  }
  return args;
}

function loadValues(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const map = new Map();
  const rows = db.prepare("SELECT id, value FROM memory").all();
  for (const row of rows) map.set(row.id, row.value);
  db.close();
  return map;
}

function main() {
  const args = parseArgs(process.argv);
  const lines = readFileSync(args.gold, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
  const items = lines.map((line) => JSON.parse(line));
  const dbPath = args.db || readFileSync(join(EVAL_DIR, "data", "snapshot.path"), "utf8").trim();
  const values = loadValues(dbPath);
  let over = 0;
  let linesOut = 0;
  for (const item of items) {
    const query = String(item.query ?? "");
    let measure = { jaccard: 0, coverMin: 0, longestRun: 0 };
    const ids = Array.isArray(item.expected_ids) ? item.expected_ids : [];
    const misses = ids.filter((id) => !values.has(id));
    if (misses.length > 0) console.error(`warn ${item.id}: expected_ids not in db: ${misses.join(",")}`);
    if (query.length >= 6 && ids.length > 0) {
      // 多条 expected 时按最大泄露算（保守）
      for (const id of ids) {
        const cand = leakOf(query, values.get(id) ?? "");
        if (cand.jaccard > measure.jaccard) measure = cand;
      }
    }
    const leak = isLeak(measure);
    if (leak) over += 1;
    console.log(`${item.id} jac=${measure.jaccard.toFixed(3)} cover=${measure.coverMin.toFixed(3)} run=${measure.longestRun}${leak ? " LEAK" : ""}`);
    item.leak = { jaccard: Number(measure.jaccard.toFixed(4)), coverMin: Number(measure.coverMin.toFixed(4)), longestRun: measure.longestRun };
    linesOut += 1;
  }
  if (args.backfill) {
    writeFileSync(args.gold, items.map((item) => JSON.stringify(item)).join("\n") + "\n", "utf8");
    console.log(`backfilled ${linesOut} rows -> ${args.gold}`);
  }
  console.log(`leak: ${over}/${items.length} over ${args.max.toFixed(3)} (jaccard) ; longestRun>=8 or coverMin>=0.5 also counts`);
  process.exit(over > args.failOver ? 1 : 0);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main();
