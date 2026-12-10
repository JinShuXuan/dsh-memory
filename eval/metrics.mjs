#!/usr/bin/env node
// eval/metrics.mjs — P0 基线指标
// 口径写死（见 dialogues/2026-12-09-memory-v2/landing/01-p0-eval.md §3.5、§6）：
//   P@1 / recall@5 / recall@5_inject / MRR@5 / precision@5 / 负样本注入误命中率
//   / 注入字符 p50-p95 / 同 subject top3 重复 / 延迟 p50-p95
// 用法：
//   node eval/metrics.mjs --db <snapshot.db> [--gold <gold.jsonl>] [--negatives <negatives.jsonl>]
//        [--holdout] [--k 5] [--diagnose] [--write-baseline] [--out <run.json>] [--quiet]
// 注意：必须用副本打开（MemoryStore.open 会 migrate / DELETE memory_vec），env 先设再动态 import。
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { loadConfig } from "../src/config.js";

const HERE = dirname(fileURLToPath(import.meta.url)); // .../eval
const EVAL_DIR = HERE;

function parseArgs(argv) {
  const args = {
    db: null,
    gold: join(EVAL_DIR, "data", "gold.jsonl"),
    negatives: join(EVAL_DIR, "data", "negatives.jsonl"),
    holdout: false,
    k: 5,
    diagnose: false,
    writeBaseline: false,
    out: null,
    quiet: false,
    modelDir: process.env.DSH_MEMORY_MODEL_DIR || "D:\\dsh-memory\\models\\Xenova\\bge-small-zh-v1.5",
  };
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === "--db") { args.db = next; i += 1; }
    else if (key === "--gold") { args.gold = next; i += 1; }
    else if (key === "--negatives") { args.negatives = next; i += 1; }
    else if (key === "--holdout") { args.holdout = true; }
    else if (key === "--k") { args.k = Number(next); i += 1; }
    else if (key === "--diagnose") { args.diagnose = true; }
    else if (key === "--write-baseline") { args.writeBaseline = true; }
    else if (key === "--out") { args.out = next; i += 1; }
    else if (key === "--quiet") { args.quiet = true; }
    else if (key === "--model-dir") { args.modelDir = next; i += 1; }
  }
  return args;
}

function sha256File(path) {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function loadJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

// 复刻 index.js:5804-5831（事件钩子的注入过滤），P0 不改插件代码所以照抄
function filterInjects(raw, cfg) {
  const relMin = Number(cfg.hitMinRel ?? 0.28);
  const autoMax = Math.max(0, Number(cfg.autoMaxPerTurn ?? 3));
  let autoUsed = 0;
  const kept = [];
  for (const h of raw) {
    if (h.status === "archived") continue;
    const rel = Number(h.rel);
    if (relMin > 0 && Number.isFinite(rel) && rel < relMin && h.kind !== "intent") continue;
    if (autoMax > 0 && h.source_type === "auto") {
      if (autoUsed >= autoMax) continue;
      autoUsed += 1;
    }
    kept.push(h);
  }
  const cap = Math.max(1, Number(cfg.hits) || 12);
  return kept.slice(0, cap);
}

function mergeByRel(rows) {
  const best = new Map();
  for (const r of rows) {
    if (!r?.id) continue;
    const prev = best.get(r.id);
    if (!prev || Number(r.rel) > Number(prev.rel)) best.set(r.id, r);
  }
  return [...best.values()].sort((a, b) => Number(b.rel ?? 0) - Number(a.rel ?? 0));
}

function subjectDup(kept, k) {
  const top = kept.slice(0, k);
  const counts = new Map();
  for (const h of top) {
    const key = String(h.subject ?? "?");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let max = 0;
  for (const n of counts.values()) if (n > max) max = n;
  return max;
}

async function scopesFor(store, session) {
  const scopes = ["global"];
  try {
    const row = store.db.prepare("SELECT scope FROM session_ws WHERE session = ? LIMIT 1").get(String(session ?? ""));
    if (!row) {
      const row2 = store.db.prepare("SELECT scope FROM session_ws WHERE session = ? LIMIT 1").get("session-" + String(session ?? ""));
      if (row2?.scope) scopes.push(row2.scope);
    } else if (row.scope) {
      scopes.push(row.scope);
    }
  } catch {
    // session_ws 不存在时只走 global
  }
  return [...new Set(scopes)];
}

async function main() {
  const args = parseArgs(process.argv);
  const dbPath = args.db || readFileSync(join(EVAL_DIR, "data", "snapshot.path"), "utf8").trim();
  if (!existsSync(dbPath)) throw new Error("db 不存在: " + dbPath);
  const dbSha = sha256File(dbPath);
  const modelDir = args.modelDir;

  const goldPath = args.holdout ? join(EVAL_DIR, "data", ".holdout", "holdout.jsonl") : args.gold;
  const gold = loadJsonl(goldPath);
  const negatives = args.holdout ? [] : loadJsonl(args.negatives);
  if (gold.length === 0 && !args.quiet) console.error("warn: 无 gold 样本: " + goldPath);

  // 副本目录 + 冻结配置（顺序不能换：env 必须在 import 前）
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = join(EVAL_DIR, ".run", stamp);
  mkdirSync(join(runDir, "index"), { recursive: true });
  copyFileSync(dbPath, join(runDir, "index", "memory.db"));
  const pinnedConfig = { schema_version: 2, sleep: { enabled: false }, fts: { enabled: true } };
  writeFileSync(join(runDir, "config.json"), JSON.stringify(pinnedConfig, null, 2), "utf8");
  const pinnedSha = sha256File(join(runDir, "config.json"));

  process.env.DSH_MEMORY_ROOT = runDir;
  process.env.DSH_MEMORY_MODEL_DIR = modelDir;
  process.env.DSH_MEMORY_NO_DOWNLOAD = "1";
  const { MemoryStore, formatHits } = await import("file:///" + join(EVAL_DIR, "..", "index.js").replace(/\\/g, "/"));

  const store = await MemoryStore.open({ root: runDir, dbPath: join(runDir, "index", "memory.db") });
  // 等向量模型 ready（open 里 ensureModel 是 fire-and-forget，不等会让检索退化成纯 FTS）
  try {
    await store.embedder.ensure();
  } catch (error) {
    console.error("embedder not ready, fallback to FTS:", error?.message ?? error);
  }
  // loadConfig 返回 { config, warnings } 包装；必须解包，否则 formatHits 拿到 undefined 的 hitsChars/inject
  const loadedCfg = loadConfig(runDir);
  const cfg = loadedCfg?.config ?? loadedCfg;

  const samples = [];
  const latencies = [];
  for (const item of gold) {
    const query = String(item.query ?? "");
    const scopes = await scopesFor(store, item.source_session);
    const raw = [];
    for (const scope of scopes) {
      const t0 = performance.now();
      const rows = await store.search(query, scope, 50);
      latencies.push(performance.now() - t0);
      raw.push(...(rows ?? []));
    }
    const merged = mergeByRel(raw);
    const kept = filterInjects(merged, cfg);
    const ids = Array.isArray(item.expected_ids) ? item.expected_ids : [];
    const topK = merged.slice(0, Math.max(args.k, 5));
    const rank = (() => {
      for (let i = 0; i < merged.length; i += 1) if (ids.includes(merged[i].id)) return i + 1;
      return -1;
    })();
    const injectRank = (() => {
      for (let i = 0; i < kept.length; i += 1) if (ids.includes(kept[i].id)) return i + 1;
      return -1;
    })();
    const hitChars = kept.length > 0 ? formatHits(kept, cfg).length : 0;
    samples.push({
      id: item.id,
      tier: item.tier,
      query,
      expected_ids: ids,
      top5: topK.map((h) => ({ id: h.id, rel: Number(Number(h.rel ?? 0).toFixed(4)) })),
      rank,
      "hit@1": rank === 1 ? 1 : 0,
      "hit@5": rank >= 1 && rank <= args.k ? 1 : 0,
      kept_ids: kept.map((h) => h.id),
      injectChars: hitChars,
      top3Subjects: kept.slice(0, 3).map((h) => h.subject),
    });
  }

  // 负样本：注入级误命中
  const negativeRows = [];
  for (const item of negatives) {
    const query = String(item.query ?? "");
    const raw = [];
    for (const scope of ["global"]) {
      const rows = await store.search(query, scope, 12);
      raw.push(...(rows ?? []));
    }
    const merged = mergeByRel(raw);
    const kept = filterInjects(merged, cfg);
    const maxRel = merged.length > 0 ? Math.max(...merged.map((h) => Number(h.rel ?? 0))) : 0;
    negativeRows.push({
      id: item.id,
      kind: item.kind,
      query,
      raw: merged.length,
      maxRel: Number(maxRel.toFixed(4)),
      kept: kept.length,
      injectChars: kept.length > 0 ? formatHits(kept, cfg).length : 0,
      falseHit: kept.length > 0 ? 1 : 0,
    });
  }

  const tierAgg = (tier) => {
    const rows = samples.filter((s) => s.tier === tier);
    const n = rows.length || 1;
    return {
      n: rows.length,
      "p@1": Number((rows.reduce((a, s) => a + s["hit@1"], 0) / n).toFixed(4)),
      "recall@5": Number((rows.reduce((a, s) => a + s["hit@5"], 0) / n).toFixed(4)),
      mrr: Number((rows.reduce((a, s) => a + (s.rank >= 1 && s.rank <= args.k ? 1 / s.rank : 0), 0) / n).toFixed(4)),
    };
  };

  const n = samples.length || 1;
  const hitCharsSorted = samples.map((s) => s.injectChars).sort((a, b) => a - b);
  const latencySorted = latencies.sort((a, b) => a - b);
  const negN = negativeRows.length || 1;

  const result = {
    version: 1,
    generatedAt: new Date().toISOString(),
    inputs: {
      db: dbPath,
      dbSha256: dbSha,
      goldSha256: existsSync(goldPath) ? sha256File(goldPath) : "",
      negativesSha256: existsSync(args.negatives) ? sha256File(args.negatives) : "",
      configSha256: pinnedSha,
      modelDir,
      runDir,
    },
    engine: { node: process.version, fts: Boolean(store.fts), vecCount: store.vec?.size ?? 0, emulation: "index.js:5804-5831" },
    limits: { note: "库内时间范围以 db 为准；sessions 数见 session_ws" },
    aggregates: {
      "p@1": Number((samples.reduce((a, s) => a + s["hit@1"], 0) / n).toFixed(4)),
      "recall@5": Number((samples.reduce((a, s) => a + s["hit@5"], 0) / n).toFixed(4)),
      "recall@5_inject": Number((samples.reduce((a, s) => a + (s.kept_ids.some((id) => s.expected_ids.includes(id)) ? 1 : 0), 0) / n).toFixed(4)),
      "mrr@5": Number((samples.reduce((a, s) => a + (s.rank >= 1 && s.rank <= args.k ? 1 / s.rank : 0), 0) / n).toFixed(4)),
      "precision@5": Number((samples.reduce((a, s) => a + s.top5.filter((h) => s.expected_ids.includes(h.id)).length / 5, 0) / n).toFixed(4)),
      fpr_inject: Number((negativeRows.reduce((a, r) => a + r.falseHit, 0) / negN).toFixed(4)),
      injectChars_p50: Math.round(pct(hitCharsSorted, 0.5)),
      injectChars_p95: Math.round(pct(hitCharsSorted, 0.95)),
      dupSubjectTop3: Number((samples.reduce((acc, s) => {
        const counts = new Map();
        for (const subject of s.top3Subjects) counts.set(subject, (counts.get(subject) ?? 0) + 1);
        let max = 0;
        for (const v of counts.values()) if (v > max) max = v;
        return acc + max;
      }, 0) / n).toFixed(2)),
      latencyMs_p50: Math.round(pct(latencySorted, 0.5)),
      latencyMs_p95: Math.round(pct(latencySorted, 0.95)),
      byTier: { A: tierAgg("A"), B: tierAgg("B") },
    },
    samples,
    negatives: negativeRows,
  };
  const outPath = args.out || (args.holdout ? join(EVAL_DIR, "data", "holdout-baseline.json") : join(EVAL_DIR, "data", "runs", stamp + ".json"));
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");

  if (args.writeBaseline) {
    const baselinePath = join(EVAL_DIR, "data", "baseline.json");
    const baseline = {
      ...result,
      snapshot: { path: dbPath, bytes: statSync(dbPath).size, sha256: dbSha },
      freezeLog: [{ at: new Date().toISOString(), dbBytes: statSync(dbPath).size }],
    };
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), "utf8");
  }

  if (!args.quiet) {
    const a = result.aggregates;
    console.log("P@1=" + a["p@1"] + " recall@5=" + a["recall@5"] + " recall@5_inject=" + a["recall@5_inject"] + " mrr@5=" + a["mrr@5"]);
    console.log("precision@5=" + a["precision@5"] + " fpr_inject=" + a.fpr_inject + " injectChars_p50=" + a.injectChars_p50 + " p95=" + a.injectChars_p95);
    console.log("dupSubjectTop3=" + a.dupSubjectTop3 + " latency_p50=" + a.latencyMs_p50 + "ms p95=" + a.latencyMs_p95 + "ms");
    console.log("byTier A=" + JSON.stringify(a.byTier.A) + " B=" + JSON.stringify(a.byTier.B));
    console.log("out=" + outPath);
  }
  try { store.db.close(); } catch { /* ignored */ }
}

main().catch((error) => {
  console.error("metrics failed:", error?.stack ?? error);
  process.exit(1);
});



