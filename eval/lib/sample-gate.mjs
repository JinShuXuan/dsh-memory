// P2 写入硬闸 · 抽样脚本（只读：不写库、不写日志）
// 用法：node eval/lib/sample-gate.mjs [--db D:\dsh-memory\index\memory.db] [--log D:\dsh-memory\memory.log]
//        [--since 2026-12-09 | --since 1796800000000] [--keep 30] [--reject 20]
// 放行样本：库内 status=active 的行（按 created_at 倒序），用当前 gateFact 回放给规则归属；
// 拒绝样本：优先解析 memory.log 的「gate：拒绝 <rule> <code> <value40>」，不足时回放库内行补足（source=回放）。
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync, copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { gateFact } from "../../p1.js";

const PROBE_CFG = { extract: { gate: "on" } };
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const dbPath = arg("--db", "D:\\dsh-memory\\index\\memory.db");
const logPath = arg("--log", "D:\\dsh-memory\\memory.log");
const keepN = Number(arg("--keep", 30));
const rejectN = Number(arg("--reject", 20));
const sinceArg = arg("--since", "");
const since = sinceArg ? (/^\d+$/.test(sinceArg) ? Number(sinceArg) : Date.parse(sinceArg)) : 0;

function openDb(path) {
  try {
    return new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    // 活动库的 WAL 可能不让只读连接挂上：拷到临时目录再读，原库不动
    const dir = mkdtempSync(join(tmpdir(), "sample-gate-"));
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = `${path}${suffix}`;
      if (existsSync(src)) copyFileSync(src, join(dir, basename(path) + suffix));
    }
    return new DatabaseSync(join(dir, basename(path)), { readOnly: true });
  }
}

const cell = (s, n = 60) => String(s ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, n);
const who = (row) => (row.author === "assistant" || row.subject === "assistant" ? "assistant" : "user");
const verdictOf = (row) =>
  gateFact({ subject: row.subject, predicate: row.predicate, value: row.value, author: who(row), sourceType: row.source_type }, PROBE_CFG);
const ruleOf = (v) => (v.code ? `${v.rule}/${v.code}` : v.rule);

const db = openDb(dbPath);
const where = since ? "AND created_at >= ?" : "";
const bind = (n) => (since ? [since, n] : [n]);
const kept = db
  .prepare(`SELECT id, subject, predicate, value, source_type, author, created_at FROM memory WHERE deleted_at IS NULL AND status = 'active' ${where} ORDER BY created_at DESC LIMIT ?`)
  .all(...bind(keepN));

const logRejects = [];
if (existsSync(logPath)) {
  const re = /gate[：:]\s*拒绝\s+(\S+)\s+(\S+)\s+(.*)$/;
  for (const line of readFileSync(logPath, "utf8").split(/\r?\n/)) {
    const m = re.exec(line);
    if (m) logRejects.push({ rule: m[1], code: m[2], value: m[3].trim().slice(0, 40), source: "日志" });
  }
}
const rejects = logRejects.slice(-rejectN);
if (rejects.length < rejectN) {
  const keptIds = new Set(kept.map((r) => r.id));
  const pool = db
    .prepare(`SELECT id, subject, predicate, value, source_type, author, created_at FROM memory WHERE deleted_at IS NULL AND status = 'active' ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...bind(2000));
  for (const row of pool) {
    if (rejects.length >= rejectN) break;
    if (keptIds.has(row.id)) continue;
    const v = verdictOf(row);
    if (v.action === "reject" || v.action === "ledger") rejects.push({ rule: ruleOf(v), code: "", value: row.value, source: "回放", row });
  }
}

const keptVerdicts = kept.map((row) => ({ row, v: verdictOf(row) }));
const dist = {};
const bump = (rule) => (dist[rule] = (dist[rule] ?? 0) + 1);
for (const { v } of keptVerdicts) bump(v.rule);
for (const r of rejects) bump(String(r.rule).split("/")[0]);
const passN = keptVerdicts.filter(({ v }) => v.action === "pass").length;
const keepRejectN = keptVerdicts.filter(({ v }) => v.action !== "pass").length;

const lines = [];
lines.push(`# P2 写入硬闸抽样（db=${dbPath}${since ? ` since=${new Date(since).toISOString().slice(0, 16)}` : ""}）`, "");
lines.push(`## 放行样本 ${kept.length}/${keepN}（库内 active，按写入时间倒序；规则由当前 gateFact 回放）`, "");
lines.push("| 条 | id | 原文 | 主语/谓词 | 规则 | 建议人判 |");
lines.push("|---|---|---|---|---|---|");
keptVerdicts.forEach(({ row, v }, i) =>
  lines.push(`| K${i + 1} | ${row.id} | ${cell(row.value)} | ${cell(row.subject, 20)}/${cell(row.predicate, 20)} | ${ruleOf(v)}（${v.action}） | |`),
);
lines.push("", `## 拒绝样本 ${rejects.length}/${rejectN}（日志 gate：拒绝 ${logRejects.length} 条；不足部分回放补足）`, "");
lines.push("| 条 | 原文 | 命中规则 | 来源 | 建议人判 |");
lines.push("|---|---|---|---|---|");
rejects.forEach((r, i) => lines.push(`| R${i + 1} | ${cell(r.value)} | ${r.rule} | ${r.source} | |`));
lines.push("", "## 统计", "");
lines.push(`- 放行：${kept.length}/${keepN}；其中当前闸 pass ${passN}、reject/ledger ${keepRejectN}、rewrite ${kept.length - passN - keepRejectN}`);
lines.push(`- 拒绝：${rejects.length}/${rejectN}（日志 ${rejects.filter((r) => r.source === "日志").length}、回放 ${rejects.filter((r) => r.source === "回放").length}）`);
lines.push(`- 规则命中分布：${Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join("  ")}`);
lines.push("", "> 人判列留空：放行判「半年后有用 Y/N/存疑」，拒绝判「Y=误杀」。通过线：放行 30 条 Y≥21；拒绝 20 条 Y≤3。");
console.log(lines.join("\n"));
