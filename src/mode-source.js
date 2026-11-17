// 2026-11-17（A7）：面板「技能 / 教训 / 决策」三模式的数据源推导与读侧归一。
//
// 勘察结论（不是猜测）：
//   1) memory.mtype 列全库 0 条非空——写入侧 store() 只有调用方显式传 mtype/type 才写，
//      所以按 mtype IN (...) 查的三个模式（index.js modeSearch、src/service.js browseRows）永远为空。
//   2) 真实语义分三处：predicate（decided_to/decided/plans_to 等）、error_ledger 表（教训）、
//      <root>/global/skills-drafts/*.md（技能草稿）。
//   3) 本模块只做「读侧归一」：把三处数据映射成与 memory 命中同形的对象，不改任何写入语义；
//      predicate → mtype 的推导只用来补空列（store() 与 reconcile 各自调用）。
//
// 口径说明：三个模式的 memory 部分同时认 mtype 与 predicate，是为了兼容历史行；
// 外部源（台账/草稿）没有 scope/subject 维度，调用方按需过滤。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { effectiveStatus, parseFrontmatter, skillsDir } from "../skill-drafts.js";

/** predicate → mtype 推导表：真实语义在 predicate，mtype 只是派生列。 */
const PREDICATE_MTYPE = {
  decided_to: "decision",
  decided: "decision",
  decides: "decision",
  plans_to: "decision",
  lesson: "lesson",
  error: "lesson",
  mistake: "lesson",
  skill: "skill",
  routine: "skill",
  procedure: "skill",
};

// 读侧谓词集合：与推导表一致；decision 严格按交付约定只认这三个（decides 靠 mtype 命中）。
export const DECISION_PREDICATES = ["decided_to", "decided", "plans_to"];
export const LESSON_PREDICATES = ["lesson", "error", "mistake"];
export const SKILL_PREDICATES = ["skill", "routine", "procedure"];

/** 三个模式的谓词口径（memory 表 mtype 为空时的兜底）。node 模式已删除，不在表里。 */
export const MODE_PREDICATES = {
  decision: DECISION_PREDICATES,
  lesson: LESSON_PREDICATES,
  skill: SKILL_PREDICATES,
};

export const MODE_SOURCES = Object.keys(MODE_PREDICATES);

const MEMORY_COLS =
  "id, subject, predicate, value, tags, status, scope, stage, mtype, layer, confidence, pinned, source_type, created_at, updated_at, summary";

/** 谓词 → mtype；不认识就 null（不猜）。 */
export function deriveMtype(predicate) {
  const key = String(predicate ?? "").trim().toLowerCase();
  return PREDICATE_MTYPE[key] ?? null;
}

function clampLimit(limit, fallback = 50) {
  const n = Number(limit);
  const v = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(Math.max(Math.round(v), 1), 500);
}

/** 命中是否属于该模式：mtype 命中 / predicate 命中 / tags 里 type:xx 命中（原 byType 口径保留）。 */
export function matchesMode(hit, mode) {
  const preds = MODE_PREDICATES[mode] ?? [];
  if (String(hit?.mtype ?? "").trim().toLowerCase() === mode) return true;
  if (preds.includes(String(hit?.predicate ?? "").trim().toLowerCase())) return true;
  const tags = Array.isArray(hit?.tags) ? hit.tags : [];
  return tags.some((t) => String(t).toLowerCase().replace(/^type:/, "") === mode);
}

/** 命中补 mtype：mtype 空但由 predicate/tags 归到本模式时，输出统一标成该模式（面板按 mtype 展示）。 */
export function normalizeModeHit(hit, mode) {
  if (!hit || typeof hit !== "object") return hit;
  const mt = String(hit.mtype ?? "").trim().toLowerCase();
  if (mt === mode) return hit;
  const derived = deriveMtype(hit.predicate);
  if (derived === mode) return { ...hit, mtype: mode };
  const tags = Array.isArray(hit.tags) ? hit.tags : [];
  const byTag = tags.some((t) => String(t).toLowerCase().replace(/^type:/, "") === mode);
  return byTag ? { ...hit, mtype: mode } : hit;
}

/**
 * memory 表里属于该模式的行（mtype 命中 或 predicate 命中）。
 * onlyActive=true 走面板浏览口径（只看生效事实：status=active 且非 staged），tool 检索不吃这个限制。
 */
export function memoryModeRows(db, mode, { query = "", onlyActive = false, limit = 200 } = {}) {
  const preds = MODE_PREDICATES[mode];
  if (!preds) return []; // node 等未知模式：由调用方回落到 facts
  const max = clampLimit(limit);
  const where = ["deleted_at IS NULL"];
  const args = [];
  const typeClause = "COALESCE(LOWER(NULLIF(mtype, '')), '') = ?";
  if (preds.length > 0) {
    where.push(`(${typeClause} OR LOWER(COALESCE(predicate, '')) IN (${preds.map(() => "?").join(",")}))`);
    args.push(mode, ...preds);
  } else {
    where.push(typeClause);
    args.push(mode);
  }
  if (onlyActive) where.push("status = 'active'", "stage <> 'staged'");
  const q = String(query ?? "").trim();
  if (q) {
    where.push("(value LIKE ? OR subject LIKE ? OR predicate LIKE ?)");
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  try {
    return db
      .prepare(`SELECT ${MEMORY_COLS} FROM memory WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, max);
  } catch {
    return [];
  }
}

function msOrZero(value) {
  const t = Date.parse(String(value ?? ""));
  return Number.isFinite(t) ? t : 0;
}

/**
 * 教训的真实数据：同一个 db 里的 error_ledger 表。
 * 空 lesson 的行不丢——value 用 root_cause/symptom/cmd 兜底并标「(待补)」，方便回头补做法。
 */
export function ledgerLessonHits(db, { query = "", limit = 50 } = {}) {
  const max = clampLimit(limit);
  try {
    const cols = new Set(db.prepare("PRAGMA table_info(error_ledger)").all().map((c) => String(c.name)));
    if (cols.size === 0) return []; // 表还没建：教训模式返回空数组，不抛错
    const where = ["(status IS NULL OR status <> 'deleted')"];
    const args = [];
    const q = String(query ?? "").trim();
    if (q) {
      where.push("(cmd LIKE ? OR symptom LIKE ? OR root_cause LIKE ? OR lesson LIKE ?)");
      args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const rows = db
      .prepare(
        `SELECT * FROM error_ledger WHERE ${where.join(" AND ")} ORDER BY COALESCE(updated_at, ts) DESC, id DESC LIMIT ?`,
      )
      .all(...args, max);
    return rows.map((row) => {
      const lesson = String(row.lesson ?? "").trim();
      const body = lesson || String(row.root_cause ?? "").trim() || String(row.symptom ?? "").trim() || String(row.cmd ?? "").trim();
      return {
        id: `err_${row.id}`,
        value: lesson ? body : `(待补) ${body || "未记录"}`,
        subject: "assistant",
        predicate: "lesson",
        mtype: "lesson",
        status: "active",
        scope: "global",
        stage: "active",
        source_type: "error_ledger",
        confidence: 1,
        created_at: msOrZero(row.ts) || msOrZero(row.updated_at),
        updated_at: msOrZero(row.updated_at) || msOrZero(row.ts),
        hits: Number(row.hits ?? 0),
        // 台账原始字段带出去，面板展开时不用二次拉库
        cmd: row.cmd ?? null,
        symptom: row.symptom ?? null,
        root_cause: row.root_cause ?? null,
        where_solution: row.where_solution ?? null,
      };
    });
  } catch {
    return [];
  }
}

function firstLine(text) {
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim().replace(/^#+\s*/, "");
    if (line) return line;
  }
  return "";
}

/**
 * 技能的真实数据：<root>/global/skills-drafts/*.md。
 * 只解析最简 front-matter（title/name、description、status、success_count），
 * 其余信息（stale）由 effectiveStatus 现算；目录不存在返回空数组而不是抛错。
 */
export function skillDraftHits(root, { query = "", limit = 50 } = {}) {
  const max = clampLimit(limit);
  const dir = skillsDir(root);
  if (!existsSync(dir)) return [];
  const q = String(query ?? "").trim().toLowerCase();
  const out = [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".md")) continue;
    const file = join(dir, entry);
    try {
      const text = readFileSync(file, "utf8");
      const { data, body } = parseFrontmatter(text);
      const title = String(data.title || data.name || firstLine(body) || entry).trim();
      const description = String(data.description || "").trim();
      if (q && !`${title} ${description} ${entry} ${body}`.toLowerCase().includes(q)) continue;
      const mtime = statSync(file).mtimeMs || 0;
      const status = effectiveStatus(
        { status: data.status, lastUsed: data.last_used, updated: data.updated, created: data.created },
        Date.now(),
      );
      out.push({
        id: `draft_${entry.replace(/\.md$/i, "")}`,
        value: title || firstLine(body) || entry,
        summary: description || null,
        subject: "assistant",
        predicate: "skill",
        mtype: "skill",
        status: "active", // 草稿在「技能」页始终可见；草稿自身状态放在 draft_status
        scope: "global",
        stage: "active",
        source_type: "skill_draft",
        confidence: 1,
        created_at: mtime,
        updated_at: mtime,
        draft_status: status,
        success_count: Number(data.success_count) || 0,
        stale: status === "stale",
      });
    } catch {
      // 单个坏文件不影响其余草稿
    }
  }
  out.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  return out.slice(0, max);
}

/** 外部数据源（不在 memory 表里的那两处）；decision 没有外部源。 */
export function externalHits(db, root, mode, { query = "", limit = 50 } = {}) {
  if (mode === "lesson") return ledgerLessonHits(db, { query, limit });
  if (mode === "skill") return skillDraftHits(root, { query, limit });
  return [];
}
