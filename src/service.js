// UI 用的宿主侧服务：只读查询 + 白名单写操作 + 系统原生目录对话框。
// 不 import 任何 client 代码，headless 环境可安全跳过。
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// 2026-11-17（A5）：/diag 单一注册权——与 index.js 的常驻诊断端点共用同一个 claim 集合
import { claimDiagPath, isDiagClaimed } from "./diag-claim.js";
// 2026-11-17（A7）：技能/教训/决策三模式的真实数据源（mtype 列历史全空，见 mode-source.js 顶部说明）
import { externalHits, memoryModeRows } from "./mode-source.js";
// 2026-12-09（面板）：skill 草稿的成熟度/成功率要能直接看，复用现成读写层，不在服务端重实现
import { listDrafts, promote as promoteDraft, skillsDir } from "../skill-drafts.js";
// 2026-12-09（面板可改）：台账改 root_cause 必须重算签名，否则去重键变孤儿
import { signatureOf } from "../error-ledger.js";

// 宿主约定：插件用 ctx.webServer.register({kind:"exact", path, handler}) 挂载
// 自己的同源 HTTP 路由，路由名由插件自定（对照 dsh-switchman 的 /api/dsh-switchman）。
const API_PREFIX = "/api/dsh-memory";

/** 挂载结果快照：/diag 会把它原样吐出来，面板据此显示真实状态。 */
const MOUNT_STATE = { mounted: false, prefix: API_PREFIX, routes: 0, failures: [], skipped: [], at: null, reason: "尚未尝试挂载", trying: false };
const IS_WIN = process.platform === "win32";

/** 配置项清单：面板按这个顺序渲染，essentials 在最上面。 */
const CONFIG_SCHEMA = [
  { group: "先改这几项", key: "root", type: "dir", label: "记忆库路径", desc: "记忆、索引、日志都放这里；改完需重启 DSH" },
  { group: "先改这几项", key: "extractor.enabled", type: "bool", label: "LLM 自动抽取", desc: "开启后用模型从对话抽事实；默认关，只用规则，零花费" },
  { group: "先改这几项", key: "extractor.apiKey", type: "secret", label: "API Key", desc: "可在此直接填：明文存 config.json（0600）；更推荐环境变量 DSH_MEMORY_API_KEY（设了优先用环境变量）" },
  { group: "先改这几项", key: "extractor.apiKeyEnv", type: "text", label: "Key 环境变量名", desc: "例如 DSH_MEMORY_API_KEY_ALT；留空则用 DSH_MEMORY_API_KEY" },
  { group: "先改这几项", key: "extractor.baseURL", type: "text", label: "接口地址", desc: "OpenAI 兼容的 /v1 地址，例如 https://api.deepseek.com/v1" },
  { group: "先改这几项", key: "extractor.model", type: "text", label: "模型名", desc: "例如 deepseek-chat；留空则不会抽取" },
  { group: "常用", key: "gate", type: "select", options: ["off", "shadow", "assist"], label: "注入闸门", desc: "assist 命中就注入；shadow 只记日志不注入；off 关闭注入" },
  { group: "常用", key: "hits", type: "number", label: "每轮注入条数", desc: "每轮最多注入几条记忆，越大越占上下文" },
  { group: "常用", key: "hitsChars", type: "number", label: "注入字符上限", desc: "注入文本的字符预算，超了截断" },
  { group: "常用", key: "sessionInjects", type: "number", label: "每会话注入次数", desc: "滑动窗口内最多注入几次，防止长会话反复注入" },
  { group: "常用", key: "sessionInjectWindow", type: "number", label: "注入窗口（轮）", desc: "按最近多少轮统计注入次数（以当前轮为锚），0 表示整会话累计" },
  // 2026-11-17（用户要求）：把调参时最常动的三档露到设置页，省得手改 config.json
  { group: "常用", key: "hitMinRel", type: "number", label: "注入相关度下限", desc: "低于此值的命中不进注入，0 = 关闭过滤；调大「每轮注入条数」时应一起调高，否则弱相关会混进来" },
  { group: "常用", key: "autoMaxPerTurn", type: "number", label: "单轮 auto 条数上限", desc: "自动抽出来的事实每轮最多带几条，其余丢弃；0 = 不限" },
  { group: "常用", key: "toolMinRel", type: "number", label: "工具检索相关度下限", desc: "memory_search 低于此值的命中不返回；与注入下限分开调" },
  { group: "常用", key: "rulesChars", type: "number", label: "常驻卡字符上限", desc: "每轮固定注入的能力声明 + 记忆自觉 + 硬约束 + 库画像的总字数上限" },
  { group: "常用", key: "rules.max", type: "number", label: "硬约束条数上限", desc: "常驻卡里 L0 硬约束最多列几条，每条约 40 字" },
  { group: "常用", key: "rules.enabled", type: "bool", label: "硬约束层开关", desc: "关掉后常驻卡不再固定带「已拍板的规矩」，只留命中注入" },
  { group: "常用", key: "rules.charsEach", type: "number", label: "单条硬约束字数", desc: "每条硬约束截断到多少字，越小越省上下文" },
  { group: "进阶", key: "link.similarMin", type: "number", label: "连边相似度阈值", desc: "两条记忆向量相似到多少才建立关联" },
  { group: "进阶", key: "link.sameFactCos", type: "number", label: "改口判定阈值", desc: "同谓词两条相似到多少才算同一件事被改写并覆盖" },
  { group: "进阶", key: "decay.auto", type: "bool", label: "启动自动遗忘", desc: "每次启动距上次超过 24 小时就跑一次衰减扫描" },
  { group: "进阶", key: "decay.tauDays", type: "number", label: "遗忘时间常数（天）", desc: "越大衰减越慢；助手结论默认 20 天" },
  { group: "进阶", key: "decay.archiveDays", type: "number", label: "归档天数", desc: "多久没访问才考虑归档，归档可恢复" },
  { group: "进阶", key: "abstract.auto", type: "bool", label: "自动归纳", desc: "开启后维护时自动重算过时的归纳" },
  { group: "进阶", key: "replay.auto", type: "bool", label: "自动重放旧对话", desc: "开启后每天回看旧对话补漏，会产生模型调用费用" },
  { group: "进阶", key: "budget.monthlyYuan", type: "number", label: "每月预算（元）", desc: "超过后自动退回纯本地规则，不再调模型" },
  // 2026-11-17（用户要求：能自己调的都给个入口）——只放标量；数组/对象/密钥名这类由 config.json 手改
  { group: "进阶", key: "budget.costPerCallYuan", type: "number", label: "单次调用估价（元）", desc: "预算扣减用的粗估单价，换成真实 token 计价后可比照调整" },
  { group: "进阶", key: "link.enabled", type: "bool", label: "关联图总开关", desc: "关掉后不建边、不带邻居，注入只剩命中本身" },
  { group: "进阶", key: "link.expandTop", type: "number", label: "注入带出邻居数", desc: "命中后额外带几条一跳邻居；0 = 不带" },
  { group: "进阶", key: "decay.enabled", type: "bool", label: "遗忘机制总开关", desc: "关掉后不再降权/归档，所有记忆等权" },
  { group: "进阶", key: "decay.archiveBelow", type: "number", label: "归档激活分阈值", desc: "激活分低于此值且久未访问才归档，默认 0.18" },
  { group: "进阶", key: "decay.archivedFactor", type: "number", label: "归档记忆检索折扣", desc: "归档不等于删除，检索时乘这个系数，默认 0.5" },
  { group: "进阶", key: "abstract.enabled", type: "bool", label: "归纳功能开关", desc: "关掉后不再产出 core 归纳，只能看原子事实" },
  { group: "进阶", key: "abstract.minAtoms", type: "number", label: "归纳最少支撑条数", desc: "一个主题至少多少条事实才够格归纳" },
  { group: "进阶", key: "replay.maxCalls", type: "number", label: "重放单批最多调用", desc: "每次重放允许的模型调用上限，直接决定花费" },
  { group: "进阶", key: "replay.perRun", type: "number", label: "重放单批段数", desc: "每次最多回看多少段旧对话" },
  { group: "高级", key: "fusion.enabled", type: "bool", label: "混合检索融合", desc: "关掉后退回 RRF 名次融合；开着用加权 BM25+向量+强度" },
  { group: "高级", key: "fusion.wBm25", type: "number", label: "融合权重 BM25", desc: "字面匹配权重，默认 0.35" },
  { group: "高级", key: "fusion.wVec", type: "number", label: "融合权重向量", desc: "语义相似权重，默认 0.55" },
  { group: "高级", key: "fusion.wStrength", type: "number", label: "融合权重强度", desc: "新鲜度 + 访问频次权重，默认 0.1" },
  { group: "高级", key: "fusion.bmScale", type: "number", label: "BM25 饱和速度", desc: "越大越快压平长文命中，默认 28" },
  { group: "高级", key: "fusion.vecBase", type: "number", label: "cos 映射基线", desc: "cos 映射到 0-1 的基线，默认 0.4" },
  { group: "高级", key: "fusion.vecSpan", type: "number", label: "cos 映射跨度", desc: "cos 映射的跨度，默认 0.45" },
  { group: "高级", key: "fts.enabled", type: "bool", label: "FTS5 全文检索", desc: "关掉后走 LIKE 兜底，慢且只认字面" },
  { group: "高级", key: "fts.dualColumn", type: "bool", label: "FTS 双列索引", desc: "seg+raw 双列，关掉退化为单列" },
  { group: "高级", key: "recallWriteback.enabled", type: "bool", label: "注入即记使用", desc: "关掉后注入不再累加 activation，记忆不会因被引用而变强" },
  { group: "高级", key: "recallWriteback.weight", type: "number", label: "使用回写权重", desc: "每次被引用给多少 activation，默认 0.5" },
  { group: "高级", key: "sleep.enabled", type: "bool", label: "睡眠巩固开关", desc: "关掉后向量补齐/抽取/维护/重放都不在空闲时段跑" },
  { group: "高级", key: "sleep.idleMin", type: "number", label: "空闲判定（分钟）", desc: "距最后一次活动超过这么多分钟才算空闲，默认 30" },
  { group: "高级", key: "sleep.maxCallsPerNight", type: "number", label: "每夜作业上限", desc: "一夜最多跑几个后台作业，默认 8" },
  { group: "高级", key: "staged.ttlDays", type: "number", label: "staged 自动归档天数", desc: "草稿超过多少天自动归档（可恢复）；0 关闭" },
  { group: "高级", key: "extractor.maxFactsPerTurn", type: "number", label: "单轮最多抽几条", desc: "LLM 抽取每次最多写几条事实，默认 5" },
  { group: "高级", key: "promote.enabled", type: "bool", label: "原子转场景", desc: "满足条数就归并成 scenario 层，当前实现基本空转，可关" },
  { group: "高级", key: "promote.minAtoms", type: "number", label: "转场景最少条数", desc: "同主题至少多少条原子事实才归并" },
  { group: "高级", key: "ui.lang", type: "select", options: ["auto", "zh-CN", "en"], label: "界面语言", desc: "auto 跟宿主语言" },
  // 2026-12-09（面板接线）：本轮新能力的五个开关。值在 config.js DEFAULTS 里已存在；
  // schema 只是让它们在设置页出现并可保存（setConfig 只收本表里的键）。
  { group: "新能力（12-09）", key: "units.enabled", type: "bool", label: "场景/线模型", desc: "按 units 索引判定场景并注入线状态；关掉后判为 general，等价未接补丁" },
  { group: "新能力（12-09）", key: "scene.enabled", type: "bool", label: "场景注入", desc: "按场景预算注入 kinds/extra；关掉后不套场景模板" },
  { group: "新能力（12-09）", key: "inject.enabled", type: "bool", label: "注入总预算", desc: "常驻卡 + 命中块合计 ≤ maxChars（默认 900）；关掉回 hitsChars/rulesChars 旧口径" },
  { group: "新能力（12-09）", key: "diversify.enabled", type: "bool", label: "注入去冗余", desc: "同一主语限制条数 + 相似度去重；关掉后按原顺序取满" },
  { group: "新能力（12-09）", key: "extract.gate", type: "boolStr", label: "写入硬闸", desc: "on：事实过闸才写；off：回旧行为。字符串开关，面板显示为复选框" },
];

function getPath(obj, key) {
  return String(key)
    .split(".")
    .reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, key, value) {
  const parts = String(key).split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (typeof cur[parts[i]] !== "object" || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

function pageRows(store, { query = "", status = "active", limit = 50, offset = 0 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);
  const where = [];
  const args = [];
  if (status && status !== "all") {
    where.push("status = ?");
    args.push(status);
  }
  if (query) {
    where.push("(value LIKE ? OR subject LIKE ? OR predicate LIKE ?)");
    args.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = Number(store.db.prepare(`SELECT COUNT(*) AS n FROM memory ${clause}`).get(...args)?.n ?? 0);
  const rows = store.db
    .prepare(
      `SELECT id, subject, predicate, value, status, layer, source_type, pinned, created_at, updated_at, last_access, access_count
         FROM memory ${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, lim, off);
  return {
    total,
    offset: off,
    limit: lim,
    items: rows.map((r) => ({ ...r, value: String(r.value ?? "").slice(0, 160), short_id: `#${String(r.id).slice(-5)}` })),
  };
}

function statsOf(store, root, config) {
  const one = (sql) => {
    try {
      return Number(store.db.prepare(sql).get()?.n ?? 0);
    } catch {
      return 0;
    }
  };
  const byStatus = {};
  try {
    for (const r of store.db.prepare("SELECT status, COUNT(*) AS n FROM memory GROUP BY status").all()) byStatus[r.status] = Number(r.n);
  } catch {
    /* ignore */
  }
  let budget = null;
  try {
    budget = store.budgetState ? store.budgetState() : null;
  } catch {
    budget = null;
  }
  let trash = 0;
  try {
    trash = readdirSync(join(root, "trash")).length;
  } catch {
    trash = 0;
  }
  // 面板概览用：主语分布（Top 10）与类型分布。任一步失败都只损失该字段，不让 /stats 整体抛错。
  let subjects = [];
  try {
    subjects = store.db
      .prepare(
        "SELECT subject, COUNT(*) AS n FROM memory WHERE subject IS NOT NULL AND subject <> '' AND status <> 'deleted' AND deleted_at IS NULL GROUP BY subject ORDER BY n DESC LIMIT 10",
      )
      .all()
      .map((r) => ({ subject: String(r.subject), count: Number(r.n ?? 0) }));
  } catch {
    subjects = [];
  }
  // modes 口径：按 memory.mtype 计数（fact/skill/lesson/decision…），未标 mtype 的记作 fact；
  // 另加入错误台账 error 一项（表不存在时为 0）。staged/archived 不在 modes 里，见 counts。
  const modes = {};
  try {
    for (const r of store.db
      .prepare("SELECT COALESCE(NULLIF(LOWER(mtype), ''), 'fact') AS k, COUNT(*) AS n FROM memory WHERE deleted_at IS NULL GROUP BY k")
      .all()) {
      modes[String(r.k)] = Number(r.n ?? 0);
    }
  } catch {
    /* ignore */
  }
  try {
    const e = store.db.prepare("SELECT COUNT(*) AS n FROM error_ledger WHERE COALESCE(status, 'active') <> 'archived'").get();
    if (e) modes.error = Number(e.n ?? 0);
  } catch {
    /* ignore */
  }
  // T1（状态可见）：注入配额。session_state 只在注入成功时写一行（index.js markInjected），
  // 这里取「最近活跃会话」（MAX(turn) 最大者）当本会话的近似，并用它自己的最大轮次作窗口锚点，
  // 与注入闸门 store.sessionInjects(session, turn) 完全同口径；表缺失时安静降级为 null。
  let injectQuota = null;
  try {
    const latest = store.db
      .prepare("SELECT session, MAX(turn) AS turn FROM session_state GROUP BY session ORDER BY turn DESC LIMIT 1")
      .get();
    if (latest?.session) {
      const cap = Number(config?.sessionInjects) || 0;
      const win = Number(config?.sessionInjectWindow) || 0;
      const turn = Number(latest.turn) || 0;
      const used = typeof store.sessionInjects === "function" ? Number(store.sessionInjects(String(latest.session), turn)) || 0 : 0;
      injectQuota = {
        session: String(latest.session),
        turn,
        used,
        cap,
        window: win,
        remaining: cap > 0 ? Math.max(0, cap - used) : null,
      };
    }
  } catch {
    injectQuota = null;
  }
  const ex = config?.extractor ?? {};
  const security = {
    plaintextKey: Boolean(ex.apiKey && !ex.apiKeyEnv),
    apiTokenEnabled: Boolean(process.env.DSH_MEMORY_API_TOKEN),
    apiKeyConfigured: Boolean(process.env.DSH_MEMORY_API_KEY || (ex.apiKeyEnv ? process.env[ex.apiKeyEnv] : "") || ex.apiKey),
  };
  return {
    root,
    gate: config?.gate ?? "assist",
    embedder: { ready: Boolean(store.embedder?.ready), dim: store.embedder?.dim ?? 0 },
    counts: {
      active: byStatus.active ?? 0,
      archived: byStatus.archived ?? 0,
      deleted: byStatus.deleted ?? 0,
      superseded: byStatus.superseded ?? 0,
      total: Object.values(byStatus).reduce((a, b) => a + b, 0),
      vectors: one("SELECT COUNT(*) AS n FROM memory_vec"),
      links: one("SELECT COUNT(*) AS n FROM memory_link"),
      pending: one("SELECT COUNT(*) AS n FROM pending_review WHERE resolution IS NULL"),
      trash,
    },
    budget,
    security,
    injectQuota,
    llm: { enabled: Boolean(config?.extractor?.enabled) },
    subjects,
    modes,
  };
}

/**
 * 2026-12-09：数据源总览——给面板「数据源」页用。
 * 分块返回（sources / errors / skills / subjects / modes / injectQuota），任一查询失败只损失该块。
 */
function overviewOf(store, root, config) {
  const all = (sql) => {
    try {
      return store.db.prepare(sql).all();
    } catch {
      return [];
    }
  };
  const n = (sql) => Number(all(sql)[0]?.n ?? 0);
  const sources = [
    { key: "facts", label: "事实", desc: "原子记忆，注入的来源", count: n("SELECT COUNT(*) AS n FROM memory WHERE deleted_at IS NULL") },
    { key: "active", label: "活跃", desc: "status=active，可被注入", count: n("SELECT COUNT(*) AS n FROM memory WHERE deleted_at IS NULL AND status = 'active'") },
    { key: "episodes", label: "对话片段", desc: "原话检索（memory_recall）", count: n("SELECT COUNT(*) AS n FROM episode") },
    { key: "abstracts", label: "归纳", desc: "跨条抽象，predicate=abstract", count: n("SELECT COUNT(*) AS n FROM memory WHERE deleted_at IS NULL AND predicate = 'abstract'") },
    { key: "staged", label: "待审", desc: "自动抽取待确认", count: n("SELECT COUNT(*) AS n FROM memory WHERE deleted_at IS NULL AND status = 'staged'") },
    { key: "vectors", label: "向量", desc: "memory_vec 行数", count: n("SELECT COUNT(*) AS n FROM memory_vec") },
    { key: "links", label: "关联", desc: "memory_link 边数", count: n("SELECT COUNT(*) AS n FROM memory_link") },
    { key: "errors", label: "错误台账", desc: "memory_error 记录", count: n("SELECT COUNT(*) AS n FROM error_ledger") },
  ];
  const errTotal = n("SELECT COUNT(*) AS n FROM error_ledger WHERE COALESCE(status, 'active') <> 'deleted'");
  const errDiagnosed = n(
    "SELECT COUNT(*) AS n FROM error_ledger WHERE COALESCE(status, 'active') <> 'deleted' AND ((root_cause IS NOT NULL AND root_cause <> '') OR (lesson IS NOT NULL AND lesson <> ''))",
  );
  const errTop = all(
    "SELECT id, hits, COALESCE(NULLIF(cmd, ''), symptom) AS what, lesson, root_cause, status FROM error_ledger WHERE COALESCE(status, 'active') <> 'deleted' ORDER BY hits DESC, id DESC LIMIT 10",
  ).map((r) => ({
    id: Number(r.id),
    hits: Number(r.hits ?? 0),
    what: String(r.what ?? "").slice(0, 80),
    lesson: String(r.lesson ?? "").slice(0, 80),
    undiagnosed: !String(r.root_cause ?? "").trim() && !String(r.lesson ?? "").trim(),
  }));
  let skills = [];
  try {
    skills = listDrafts({ root }).map((d) => ({
      title: String(d.title ?? d.name ?? d.file ?? "").slice(0, 60),
      status: String(d.status ?? ""),
      ok: Number(d.successCount ?? d.ok ?? 0),
      fail: Number(d.failCount ?? d.fail ?? 0),
    }));
  } catch {
    skills = [];
  }
  const subjects = all(
    "SELECT subject, COUNT(*) AS n FROM memory WHERE deleted_at IS NULL AND subject IS NOT NULL AND subject <> '' GROUP BY subject ORDER BY n DESC LIMIT 12",
  ).map((r) => ({ subject: String(r.subject), count: Number(r.n ?? 0) }));
  const modes = {};
  for (const r of all("SELECT COALESCE(NULLIF(LOWER(mtype), ''), 'fact') AS k, COUNT(*) AS n FROM memory WHERE deleted_at IS NULL GROUP BY k")) {
    modes[String(r.k)] = Number(r.n ?? 0);
  }
  return {
    ok: true,
    at: new Date().toISOString(),
    root,
    gate: config?.gate ?? "assist",
    sources,
    errors: { total: errTotal, diagnosed: errDiagnosed, undiagnosed: Math.max(0, errTotal - errDiagnosed), top: errTop },
    skills: { count: skills.length, items: skills.slice(0, 20) },
    subjects,
    modes,
  };
}

// ── 2026-12-09（面板接线）：线/睡眠/归档三块只读数据 + 归档批量恢复 ──────────
// 全部兜底：文件读不到、store 没开、表缺列都转成 {ok:false,reason} 或空表，不让面板整页挂掉。
function readJsonOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const UNITS_SAMPLE_QUERY = "继续学 CSP";
/** GET /units：场景表 + 线摘要 + 示例判定。读不到目录时返回空表与 reason。 */
function unitsOf(cfg) {
  const dir = String(cfg?.units?.indexDir || "D:\\dsh-repo\\units");
  const table = readJsonOrNull(join(dir, "index.json"));
  const scenesFile = readJsonOrNull(join(dir, "scenarios.json"));
  const rawUnits = Array.isArray(table?.units) ? table.units : [];
  const scenes = scenesFile?.scenes && typeof scenesFile.scenes === "object" ? scenesFile.scenes : {};
  const missing = [];
  if (!table) missing.push("index.json");
  if (!scenesFile) missing.push("scenarios.json");
  const sample = { query: UNITS_SAMPLE_QUERY, scene: "general", unit: "" };
  if (table) {
    const lower = sample.query.toLowerCase();
    const hit = rawUnits.find((u) =>
      (Array.isArray(u?.keywords) ? u.keywords : []).some((k) => {
        const kw = String(k ?? "").toLowerCase();
        return kw && lower.includes(kw);
      }),
    );
    const enabled = cfg?.units?.enabled !== false;
    sample.scene = enabled && hit?.kind && scenes[hit.kind] ? hit.kind : "general";
    sample.unit = enabled && hit ? String(hit.slug ?? "") : "";
  }
  return {
    ok: true,
    scenes,
    units: rawUnits.map((u) => ({
      slug: u?.slug ?? "",
      kind: u?.kind ?? "",
      status: u?.status ?? "",
      current_stage: u?.current_stage ?? "",
      next_step: u?.next_step ?? "",
      last_progress_at: u?.last_progress_at ?? "",
    })),
    sample,
    indexDir: dir,
    reason: missing.length ? `读不到 ${join(dir, missing[0])}` : undefined,
  };
}

/** GET /sleep：上次成功时间、补跑阈值、最近 10 条 kind='sleep' 作业。 */
function sleepOf(store, cfg) {
  try {
    const row = store.db.prepare("SELECT v FROM meta WHERE k = ?").get("sleep:last_ok");
    const raw = row?.v == null ? null : Number(row.v);
    const jobs = store.db
      .prepare("SELECT id, key, status, attempts, updated_at, last_error FROM jobs WHERE kind = 'sleep' ORDER BY updated_at DESC LIMIT 10")
      .all();
    return {
      ok: true,
      lastOk: Number.isFinite(raw) ? raw : null,
      catchUpHours: Number(cfg?.sleep?.catchUpHours) || 0,
      jobs: Array.isArray(jobs) ? jobs : [],
    };
  } catch (error) {
    const msg = String(error?.message ?? error);
    return { ok: false, code: "NO_STORE", reason: msg, message: `读不到睡眠作业：${msg}` };
  }
}

/** GET /archived：archived 事实列表 + 总数；limit 默认 50、封顶 50。 */
function archivedOf(store, opts = {}) {
  try {
    const lim = Math.min(Math.max(Number(opts?.limit) || 50, 1), 50);
    const q = String(opts?.q ?? "").trim();
    const where = ["status = 'archived'", "deleted_at IS NULL"];
    const args = [];
    if (q) {
      where.push("(value LIKE ? OR subject LIKE ? OR predicate LIKE ?)");
      args.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const clause = `WHERE ${where.join(" AND ")}`;
    const total = Number(store.db.prepare(`SELECT COUNT(*) AS n FROM memory ${clause}`).get(...args)?.n ?? 0);
    const rows = store.db
      .prepare(`SELECT id, value, subject, predicate, created_at FROM memory ${clause} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, lim);
    return { ok: true, total, limit: lim, items: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    const msg = String(error?.message ?? error);
    return { ok: false, code: "NO_STORE", reason: msg, message: `读不到归档：${msg}` };
  }
}

/** POST /restore-archived：status archived→active，写 panel_audit（via='panel'）。 */
function restoreArchivedOf(store, ids) {
  if (!Array.isArray(ids)) return { ok: false, code: "BAD_ARGS", message: "ids 必须是数组" };
  const list = [...new Set(ids.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (list.length > 50) return { ok: false, code: "TOO_MANY", message: "每批最多 50 条" };
  if (!list.length) return { ok: true, restored: 0, requested: 0 };
  try {
    let restored = 0;
    for (const id of list) {
      const hitCount = Number(
        store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE id = ? AND status = 'archived' AND deleted_at IS NULL").get(id)?.n ?? 0,
      );
      if (!hitCount) continue;
      store.db.prepare("UPDATE memory SET status = 'active' WHERE id = ? AND status = 'archived' AND deleted_at IS NULL").run(id);
      restored += hitCount;
    }
    if (restored > 0) {
      auditOf(store, "restore-archived", list.slice(0, 10).join(","), { status: "archived", count: list.length }, { status: "active", restored });
    }
    return { ok: true, restored, requested: list.length };
  } catch (error) {
    return { ok: false, code: "RESTORE_FAILED", message: `恢复失败：${String(error?.message ?? error)}` };
  }
}

// ── 2026-12-09（面板可改）────────────────────────────────────────────────────
// 之前的短板：面板只能看和软删。这里补四类写操作 + 一条写入审计，
// 所有写入口都经过白名单校验，越界字段一律丢弃（宁可少改，不许改错）。

const AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS panel_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT,
  action TEXT,
  target TEXT,
  before TEXT,
  after TEXT,
  via TEXT DEFAULT 'panel'
);`;

/** node:sqlite 的行是 null 原型对象，String(row) 会抛；统一走这里转文本。 */
function safeText(value, max = 400) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.slice(0, max);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return "";
  }
}

/** 审计只记 400 字，写失败绝不影响主操作。 */
function auditOf(store, action, target, before, after) {
  try {
    store.db.exec(AUDIT_DDL);
    store.db
      .prepare("INSERT INTO panel_audit (at, action, target, before, after, via) VALUES (?, ?, ?, ?, ?, 'panel')")
      .run(new Date().toISOString(), safeText(action, 40), safeText(target, 120), safeText(before), safeText(after));
    return true;
  } catch (error) {
    if (process.env.DSH_MEMORY_AUDIT_DEBUG) console.error("panel_audit 写入失败：", String(error?.message ?? error));
    return false;
  }
}

function auditListOf(store, limit = 20) {
  try {
    store.db.exec(AUDIT_DDL);
    return store.db.prepare("SELECT id, at, action, target, before, after, via FROM panel_audit ORDER BY id DESC LIMIT ?").all(Math.max(1, Math.min(100, Number(limit) || 20)));
  } catch {
    return [];
  }
}

const LEDGER_SORTS = new Set(["hits", "id", "updated_at"]);

function ledgerRowsOf(store, opts = {}) {
  const q = String(opts.q ?? "").trim();
  const only = String(opts.only ?? "all");
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 30));
  const offset = Math.max(0, Number(opts.offset) || 0);
  const sort = LEDGER_SORTS.has(String(opts.sort)) ? String(opts.sort) : "hits";
  const where = ["COALESCE(status, 'active') <> 'deleted'"];
  const params = [];
  if (q) {
    where.push("(cmd LIKE ? ESCAPE '\\' OR symptom LIKE ? ESCAPE '\\' OR lesson LIKE ? ESCAPE '\\' OR root_cause LIKE ? ESCAPE '\\')");
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(like, like, like, like);
  }
  if (only === "undiagnosed") where.push("((root_cause IS NULL OR root_cause = '') AND (lesson IS NULL OR lesson = ''))");
  if (only === "diagnosed") where.push("((root_cause IS NOT NULL AND root_cause <> '') OR (lesson IS NOT NULL AND lesson <> ''))");
  const order = sort === "hits" ? "hits DESC, id DESC" : sort === "updated_at" ? "updated_at DESC, id DESC" : "id DESC";
  const rows = (() => {
    try {
      return store.db
        .prepare(
          `SELECT id, hits, cmd, symptom, root_cause, lesson, where_solution, status, updated_at FROM error_ledger
           WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset);
    } catch {
      return [];
    }
  })();
  const total = (() => {
    try {
      return Number(store.db.prepare(`SELECT COUNT(*) AS n FROM error_ledger WHERE ${where.join(" AND ")}`).get(...params)?.n ?? 0);
    } catch {
      return 0;
    }
  })();
  return { ok: true, total, limit, offset, rows };
}

/** 只允许补诊断字段；改 root_cause 必须重算签名，否则去重键会变成孤儿。 */
function ledgerEditOf(store, patch = {}) {
  const n = Number(patch.id);
  if (!Number.isFinite(n)) return { ok: false, code: "NO_ID", message: "需要 id" };
  let row;
  try {
    row = store.db.prepare("SELECT * FROM error_ledger WHERE id = ?").get(n);
  } catch {
    return { ok: false, code: "NO_LEDGER" };
  }
  if (!row) return { ok: false, code: "NOT_FOUND" };
  const next = { root_cause: patch.root_cause, lesson: patch.lesson, where_solution: patch.where_solution };
  const sets = [];
  const params = [];
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    params.push(String(v ?? "").slice(0, 300));
  }
  if (String(patch.status ?? "") === "deleted") {
    sets.push("status = 'deleted'");
  } else if (patch.status !== undefined) {
    sets.push("status = 'active'");
  }
  if (!sets.length) return { ok: false, code: "NO_FIELDS" };
  const rootCause = next.root_cause !== undefined ? String(next.root_cause ?? "") : String(row.root_cause ?? "");
  sets.push("signature = ?", "updated_at = ?");
  params.push(signatureOf(String(row.cmd ?? ""), rootCause), new Date().toISOString(), n);
  try {
    store.db.prepare(`UPDATE error_ledger SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  } catch (error) {
    return { ok: false, code: "UPDATE_FAILED", message: String(error?.message ?? error).slice(0, 160) };
  }
  auditOf(store, "ledger-update", `#${n}`, { root_cause: row.root_cause, lesson: row.lesson, status: row.status }, next);
  return { ok: true, id: n, diagnosed: Boolean(rootCause || next.lesson || row.lesson) };
}

async function probeOf(store, opts = {}, config = {}) {
  const q = String(opts.q ?? "").trim();
  if (!q) return { ok: false, code: "NO_QUERY" };
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 8));
  const scope = String(opts.scope ?? "global");
  const started = Date.now();
  let rows = [];
  try {
    rows = await store.search(q, scope, limit);
  } catch (error) {
    return { ok: false, code: "SEARCH_FAILED", message: String(error?.message ?? error).slice(0, 160) };
  }
  const relMin = Number(config?.hitMinRel ?? 0.28);
  return {
    ok: true,
    q,
    scope,
    ms: Date.now() - started,
    relMin,
    rows: (rows ?? []).map((r) => ({
      id: r.id,
      rel: Number(r.rel ?? 0),
      subject: r.subject ?? "",
      predicate: r.predicate ?? "",
      value: String(r.value ?? "").slice(0, 120),
      status: r.status ?? "",
      source_type: r.source_type ?? "",
      belowThreshold: relMin > 0 && Number(r.rel ?? 0) < relMin,
    })),
  };
}

/** 系统原生目录选择框（Windows）。非 Windows 返回 UNSUPPORTED。 */
function pickDirectory() {
  if (!IS_WIN) return Promise.resolve({ ok: false, code: "UNSUPPORTED" });
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "$f = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$f.Description = '选择记忆库目录'",
    "$f.ShowNewFolderButton = $true",
    "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.SelectedPath) }",
  ].join("; ");
  return new Promise((resolvePromise) => {
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", script], { timeout: 180000, windowsHide: true }, (error, stdout) => {
      const path = String(stdout || "").trim();
      if (error || !path) resolvePromise({ ok: false, code: error ? "DIALOG_FAILED" : "CANCELLED" });
      else resolvePromise({ ok: true, path });
    });
  });
}

/** 系统原生保存框（Windows），返回目标文件路径。 */
function pickSavePath(defaultName) {
  if (!IS_WIN) return Promise.resolve({ ok: false, code: "UNSUPPORTED" });
  const safe = String(defaultName || "memory-export.jsonl").replace(/'/g, "");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms | Out-Null",
    "$f = New-Object System.Windows.Forms.SaveFileDialog",
    "$f.Filter = 'JSON Lines (*.jsonl)|*.jsonl|所有文件 (*.*)|*.*'",
    `$f.FileName = '${safe}'`,
    "if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($f.FileName) }",
  ].join("; ");
  return new Promise((resolvePromise) => {
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", script], { timeout: 180000, windowsHide: true }, (error, stdout) => {
      const path = String(stdout || "").trim();
      if (error || !path) resolvePromise({ ok: false, code: error ? "DIALOG_FAILED" : "CANCELLED" });
      else resolvePromise({ ok: true, path });
    });
  });
}

function openFolder(path) {
  if (!IS_WIN) return { ok: false, code: "UNSUPPORTED" };
  const target = resolve(String(path || ""));
  if (!target || target.split(sep).length < 2) return { ok: false, code: "BAD_PATH" };
  try {
    const child = spawn("explorer.exe", [target], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
}

function openEnvDialog() {
  if (!IS_WIN) return { ok: false, code: "UNSUPPORTED" };
  try {
    const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const child = spawn(join(sysRoot, "System32", "rundll32.exe"), ["sysdm.cpl,EditEnvironmentVariables"], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return { ok: true, hint: "用户变量 → 新建 → DSH_MEMORY_API_KEY → 值粘贴 Key → 确定，然后重启 DSH" };
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) };
  }
}

function exportFacts(store, target) {
  const rows = store.db
    .prepare(
      "SELECT id, subject, predicate, value, tags, status, layer, confidence, scope, source_type, created_at, updated_at FROM memory WHERE status='active' AND deleted_at IS NULL ORDER BY created_at",
    )
    .all();
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, rows.map((r) => JSON.stringify({ ...r, tags: JSON.parse(r.tags || "[]") })).join("\n") + "\n", "utf8");
  return { path: target, count: rows.length };
}

const UI_HTML = join(dirname(fileURLToPath(import.meta.url)), "ui.html");
const PKG_JSON = join(dirname(UI_HTML), "..", "package.json");

/**
 * 2026-11-17（A7）：skill/lesson/decision 的浏览行。
 * memory 里按 mtype∪predicate 取，再并上外部源（台账教训行 / 草稿技能行），合并后统一排序分页——
 * 外部源没有 scope/subject 维度，subject 过滤在合并后按字段做。
 */
function browseModeRows(store, kind, { q, subj, lim, off }) {
  let rows = [];
  try {
    rows = memoryModeRows(store.db, kind, { query: q, onlyActive: true, limit: 500 });
  } catch {
    rows = [];
  }
  let ext = [];
  try {
    ext = externalHits(store.db, store.base ?? store.root, kind, { query: q, limit: 500 });
  } catch {
    ext = [];
  }
  let all = [...rows, ...ext];
  if (subj) all = all.filter((r) => String(r.subject ?? "") === subj);
  all.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  return {
    mode: kind,
    total: all.length,
    limit: lim,
    offset: off,
    rows: all.slice(off, off + lim).map((r) => ({
      ...r,
      value: String(r.value ?? "").slice(0, 160),
      short_id: `#${String(r.id).slice(-5)}`,
    })),
  };
}

/** 浏览用：把「模式」翻译成 SQL 条件。错误模式走台账表。 */
function browseRows(store, { mode = "facts", query = "", subject = "", limit = 50, offset = 0 } = {}) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const q = String(query || "").trim();
  const subj = String(subject || "").trim();
  // 2026-11-17（A7）：node 模式已删除（mtype 里永远没有 node，面板入口只留空页），未知模式回落 facts
  const kind = mode === "error" ? "error" : ["facts", "all", "staged", "archive", "timeline", "skill", "lesson", "decision", "trash"].includes(mode) ? mode : "facts";

  if (kind === "error") {
    const where = [];
    const args = [];
    if (q) {
      where.push("(cmd LIKE ? OR symptom LIKE ? OR lesson LIKE ? OR root_cause LIKE ?)");
      args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }
    const w = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    try {
      const total = store.db.prepare(`SELECT COUNT(*) AS n FROM error_ledger${w}`).get(...args)?.n ?? 0;
      const rows = store.db
        .prepare(`SELECT id, cmd, symptom, lesson, root_cause, where_solution, status, hits, updated_at FROM error_ledger${w} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
        .all(...args, lim, off);
      return { mode: kind, total, limit: lim, offset: off, rows };
    } catch {
      return { mode: kind, total: 0, limit: lim, offset: off, rows: [] };
    }
  }

  // 2026-11-17（A7）：skill/lesson/decision 的真实数据源不是 memory.mtype 单列（mtype 历史全空），
  // 改走 mode-source.js：predicate 兜底 + error_ledger（教训）+ skills-drafts（技能）。
  if (["skill", "lesson", "decision"].includes(kind)) {
    return browseModeRows(store, kind, { q, subj, lim, off });
  }

  // T1（回收站）：软删有两种口径——老版 remove() 只把 status 置 'deleted'，新版还写 deleted_at；
  // trash 模式把两者都收进来，其余模式仍只认未删除行（deleted_at IS NULL）。
  const where = kind === "trash" ? ["(deleted_at IS NOT NULL OR status = 'deleted')"] : ["deleted_at IS NULL"];
  const args = [];
  if (kind === "trash") {
    /* 条件已由上面 where 初值限定 */
  } else if (kind === "staged") where.push("stage = 'staged'");
  else if (kind === "archive") where.push("status = 'archived'");
  else if (kind === "timeline" || kind === "all") {
    /* 不限状态 */
  } else where.push("status = 'active'", "stage <> 'staged'");
  if (subj) {
    where.push("subject = ?");
    args.push(subj);
  }
  if (q) {
    where.push("(value LIKE ? OR subject LIKE ? OR predicate LIKE ?)");
    args.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const w = ` WHERE ${where.join(" AND ")}`;
  const total = store.db.prepare(`SELECT COUNT(*) AS n FROM memory${w}`).get(...args)?.n ?? 0;
  const rows = store.db
    .prepare(
      `SELECT id, subject, predicate, value, tags, status, scope, stage, mtype, layer, confidence, pinned, source_type, created_at, updated_at, last_access, access_count, deleted_at FROM memory${w} ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, lim, off)
    .map((r) => ({ ...r, value: String(r.value ?? "").slice(0, 160), short_id: `#${String(r.id).slice(-5)}` }));
  return { mode: kind, total, limit: lim, offset: off, rows };
}

/** 掩码占位符判定：GET /config 下发的密钥形如 sk-…abcd / *** / ••••，回写时不能当真值。 */
const SECRET_KEY_RE = /(^|[._])(api[-_]?key|key|token|secret|password)$/i;
const MASK_MARKERS = ["…", "***", "••"];
function isMaskedSecret(field, value) {
  if (!(field?.type === "secret" || SECRET_KEY_RE.test(String(field?.key || "")))) return false;
  const s = typeof value === "string" ? value : "";
  return s !== "" && MASK_MARKERS.some((m) => s.includes(m));
}

/** 一行日志脱敏：密钥、Bearer 头、以及绝对路径只保留末两级。 */
function redactLine(input) {
  let t = String(input ?? "");
  t = t.replace(/sk-[A-Za-z0-9_-]{4,}/g, "sk-***");
  t = t.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+/gi, "$1 ***");
  t = t.replace(/((?:"?(?:api[_-]?key|token|secret|password)"?)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1***");
  t = t.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, (m) => {
    const parts = m.split(/[\\/]+/).filter(Boolean);
    return parts.length <= 2 ? m : `…${sep}${parts.slice(-2).join(sep)}`;
  });
  return t.slice(0, 400);
}

function logTail(maxLines = 30, root = "") {
  // 2026-11-17（A5）：优先从真实 root 读 memory.log（旧实现只拼包目录，store 打开后 /diag 的
  // logTail 常常是空的 → 面板「日志」页永远「没有日志可显示」）。root 为空时退回旧的包内候选。
  const rootLog = root ? join(String(root), "memory.log") : null;
  const candidates = [
    ...(rootLog ? [rootLog, `${rootLog}.1`] : []),
    join(dirname(UI_HTML), "..", "memory.log"),
    join(dirname(UI_HTML), "..", "memory.log.1"),
  ];
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const size = statSync(file).size;
      const span = Math.min(size, 32 * 1024);
      const buf = Buffer.alloc(span);
      const fd = openSync(file, "r");
      try {
        readSync(fd, buf, 0, span, size - span);
      } finally {
        closeSync(fd);
      }
      const lines = buf.toString("utf8").split(/\r?\n/).filter((l) => l.trim());
      return lines.slice(-maxLines).map(redactLine);
    } catch {
      /* 换下一个候选 */
    }
  }
  return [];
}

/**
 * /diag 的数据：全部字段单独兜底，绝不因某张表缺失而抛错。
 * 2026-11-17（A5）：导出给 index.js 的常驻诊断端点合并用——同一条 /api/dsh-memory/diag 只注册一次，
 * 由 index.js 抢先 claim 时它会把本函数的字段并入自己的 payload（见 index.js diagPayload）。
 */
export function diagOf(store, api) {
  const one = (sql) => {
    try {
      return Number(store.db.prepare(sql).get()?.n ?? 0);
    } catch {
      return 0;
    }
  };
  let version = "unknown";
  try {
    version = String(JSON.parse(readFileSync(PKG_JSON, "utf8")).version || "unknown");
  } catch {
    /* ignore */
  }
  return {
    ok: true,
    version,
    apiPrefix: API_PREFIX,
    mount: { ...MOUNT_STATE, failures: MOUNT_STATE.failures.slice() },
    counts: {
      active: one("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND deleted_at IS NULL"),
      staged: one("SELECT COUNT(*) AS n FROM memory WHERE stage = 'staged' AND deleted_at IS NULL"),
      archive: one("SELECT COUNT(*) AS n FROM memory WHERE status = 'archived'"),
      errors: one("SELECT COUNT(*) AS n FROM error_ledger WHERE COALESCE(status, 'active') <> 'archived'"),
      edges: one("SELECT COUNT(*) AS n FROM memory_link"),
    },
    channels: { fts: Boolean(store.fts), vec: Boolean(store.embedder?.ready) },
    subjects: (() => {
      try {
        return store.db
          .prepare(
            "SELECT subject, COUNT(*) AS n FROM memory WHERE subject IS NOT NULL AND subject <> '' AND status <> 'deleted' AND deleted_at IS NULL GROUP BY subject ORDER BY n DESC LIMIT 10",
          )
          .all()
          .map((r) => ({ subject: String(r.subject), count: Number(r.n ?? 0) }));
      } catch {
        return [];
      }
    })(),
    logTail: logTail(30, api?.root),
    client: { declared: true, slots: ["settings.section", "sidebar.pannellist"] },
  };
}

/**
 * @param {object} ctx cordis 上下文
 * @param {object} store MemoryStore
 * @param {object} api { root, loadConfig, saveConfig, maskKey }
 */
export function attachService(ctx, store, api) {
  const within = (p) => {
    try {
      const abs = resolve(String(p));
      const root = resolve(api.root);
      return abs === root || abs.startsWith(root + sep);
    } catch {
      return false;
    }
  };

  const service = {
    stats: () => statsOf(store, api.root, api.loadConfig()),
    overview: () => overviewOf(store, api.root, api.loadConfig()),
    // 2026-12-09（面板接线）：线/睡眠/归档；读不到一律空表 + reason，不抛
    units: () => unitsOf(api.loadConfig()),
    sleep: () => sleepOf(store, api.loadConfig()),
    archived: (q) => archivedOf(store, q),
    restoreArchived: (ids) => restoreArchivedOf(store, ids),
    // 事实行内编辑：白名单字段，走 store.applyEdit（重算 content_hash + 重建 FTS + 重写 md）
    update: (id, patch) => {
      if (!id) return { ok: false, code: "BAD_ARGS", message: "需要 id" };
      let before;
      try {
        before = store.db.prepare("SELECT id, value, subject, predicate, tags, pinned FROM memory WHERE (id = ? OR id LIKE ?) AND deleted_at IS NULL").get(String(id), `%${String(id)}%`);
      } catch {
        return { ok: false, code: "NO_STORE" };
      }
      if (!before) return { ok: false, code: "NOT_FOUND" };
      if (typeof store.applyEdit !== "function") return { ok: false, code: "UNSUPPORTED", message: "store 版本过旧，缺少 applyEdit" };
      try {
        const r = store.applyEdit(before.id, patch ?? {});
        auditOf(store, "update", `#${before.id}`, before, patch ?? {});
        return { ok: true, ...r };
      } catch (error) {
        const msg = String(error?.message ?? error);
        const known = ["EMPTY_VALUE", "VALUE_TOO_LONG", "NOT_FOUND"];
        const code = /UNIQUE|CONSTRAINT/i.test(msg) ? "DUPLICATE" : known.includes(msg) ? msg : "UPDATE_FAILED";
        return { ok: false, code, message: msg.slice(0, 160) };
      }
    },
    ledger: (opts) => ledgerRowsOf(store, opts ?? {}),
    fact: (id) => {
      const key = String(id ?? "").trim();
      if (!key) return { ok: false, code: "NO_ID" };
      try {
        const row = store.db.prepare("SELECT id, subject, predicate, value, tags, pinned, status, scope, source_type, updated_at FROM memory WHERE (id = ? OR id LIKE ?) AND deleted_at IS NULL").get(key, `%${key}%`);
        if (!row) return { ok: false, code: "NOT_FOUND" };
        let tags = [];
        try {
          const parsed = JSON.parse(String(row.tags ?? "[]"));
          tags = Array.isArray(parsed) ? parsed : [];
        } catch {
          tags = String(row.tags ?? "").split(/[,\s]+/).filter(Boolean);
        }
        return { ok: true, fact: { ...row, tags, pinned: Boolean(row.pinned) } };
      } catch (error) {
        return { ok: false, code: "READ_FAILED", message: String(error?.message ?? error).slice(0, 160) };
      }
    },
    ledgerUpdate: (patch) => ledgerEditOf(store, patch ?? {}),
    normalize: (opts) => {
      if (typeof store.normalizeSubjects !== "function") return { ok: false, code: "UNSUPPORTED" };
      const apply = opts?.apply === true || opts?.mode === "apply";
      const r = store.normalizeSubjects({ dryRun: !apply });
      auditOf(store, apply ? "normalize-apply" : "normalize-preview", String(r?.count ?? 0), "", (r?.changes ?? []).slice(0, 20));
      return r;
    },
    probe: (opts) => probeOf(store, opts ?? {}, api.loadConfig()),
    audit: (opts) => ({ ok: true, rows: auditListOf(store, opts?.limit ?? 20) }),
    skill: async (opts = {}) => {
      const action = String(opts.action ?? "list");
      try {
        if (action === "list") return { ok: true, items: listDrafts({ root: api.root }) };
        if (action === "promote") return { ok: true, ...promoteDraft(opts.target, opts.outcome, { root: api.root }) };
        if (action === "remove") {
          const name = String(opts.target ?? "");
          if (!name || name.includes("..") || name.includes("/") || name.includes("\\")) return { ok: false, code: "BAD_TARGET" };
          const file = join(skillsDir(api.root), name.endsWith(".md") ? name : `${name}.md`);
          if (!existsSync(file)) return { ok: false, code: "NOT_FOUND" };
          rmSync(file);
          auditOf(store, "skill-remove", name, "", "");
          return { ok: true, removed: name };
        }
        return { ok: false, code: "BAD_ACTION", message: "action = list | promote | remove" };
      } catch (error) {
        return { ok: false, code: "SKILL_FAILED", message: String(error?.message ?? error).slice(0, 160) };
      }
    },
    list: (opts) => pageRows(store, opts),
    diag: () => diagOf(store, api),
    browse: (opts) => browseRows(store, opts ?? {}),
    // 面板行内「钉选」：直接改 memory.pinned（与 memory_pin 工具同口径），复用 store 的卡片刷新（若存在）。
    pin: (id, pinned) => {
      if (!id) return { ok: false, code: "BAD_ARGS" };
      const flag = pinned === false || pinned === 0 || pinned === "0" || pinned === "false" ? 0 : 1;
      const row = store.db.prepare("SELECT id FROM memory WHERE (id = ? OR id LIKE ?) AND deleted_at IS NULL").get(String(id), `%${String(id)}`);
      if (!row) return { ok: false, code: "NOT_FOUND" };
      store.db.prepare("UPDATE memory SET pinned = ?, pin_source = 'manual', updated_at = ? WHERE id = ?").run(flag, new Date().toISOString(), row.id);
      try {
        store.refreshCard?.(row.id);
      } catch {
        /* 卡片刷新失败不影响本体 */
      }
      return { ok: true, id: row.id, pinned: Boolean(flag) };
    },
    // T1（staged 采纳）：暂存条（stage='staged'）不进注入池，面板一键改回 active。
    // 与 memory_store 的 stage 口径一致（index.js 写入时 auto/inferred 默认 staged）。
    stagedApprove: (id) => {
      const key = String(id ?? "").trim();
      if (!key) return { ok: false, code: "BAD_ARGS" };
      const row = store.db
        .prepare("SELECT id, stage FROM memory WHERE (id = ? OR id LIKE ?) AND deleted_at IS NULL")
        .get(key, `%${key}%`);
      if (!row) return { ok: false, code: "NOT_FOUND" };
      store.db.prepare("UPDATE memory SET stage = 'active' WHERE id = ?").run(row.id);
      try {
        store.refreshCard?.(row.id);
      } catch {
        /* 卡片刷新失败不影响本体 */
      }
      return { ok: true, id: row.id, stage: "active", was: row.stage ?? null };
    },
    // T1（采纳全部高置信）：confidence 是 memory 表的 REAL 列（默认 1.0），阈值默认 0.9。
    stagedApproveHigh: (minConfidence) => {
      const raw = Number(minConfidence);
      const min = Math.min(Math.max(Number.isFinite(raw) && raw > 0 ? raw : 0.9, 0), 1);
      const where = "stage = 'staged' AND deleted_at IS NULL AND COALESCE(confidence, 1) >= ?";
      // 先数后改：不同 SQLite 绑定对 run().changes 的支持不一致，计数用 COUNT 更稳。
      const total = Number(store.db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${where}`).get(min)?.n ?? 0);
      if (total === 0) return { ok: true, updated: 0, minConfidence: min };
      store.db.prepare(`UPDATE memory SET stage = 'active' WHERE ${where}`).run(min);
      return { ok: true, updated: total, minConfidence: min };
    },
    pending: () => {
      try {
        return store.listPending(50);
      } catch {
        return [];
      }
    },
    approve: (id) => store.resolvePending({ id, action: "approve" }),
    reject: (id) => store.resolvePending({ id, action: "rejected" }),
    softDelete: (id) => {
      if (store.remove) return store.remove({ idOrSuffix: id, reason: "ui" });
      return { ok: false, code: "UNSUPPORTED" };
    },
    // T1（回收站恢复）：store.restore(idOrSuffix) 收字符串（index.js:2217；memory_restore 工具也按字符串调）。
    // 旧写法传 { idOrSuffix } 会被 get() 当对象取成 "[object Object]"，恒 NOT_FOUND。
    // 另外新版软删会写 deleted_at，恢复后必须置空，否则仍被所有 deleted_at IS NULL 的查询过滤掉。
    restore: (id) => {
      if (!store.restore) return { ok: false, code: "UNSUPPORTED" };
      const r = store.restore(String(id ?? ""));
      const target = r?.restored ?? r?.already ?? null;
      if (target != null) {
        try {
          store.db.prepare("UPDATE memory SET deleted_at = NULL WHERE id = ?").run(target);
        } catch {
          /* 老库没有 deleted_at 列时不强求 */
        }
      }
      return r;
    },
    maintenance: (action) => {
      const a = String(action || "").toLowerCase();
      if (a === "rebuild-dry") return { ok: true, action: a, plan: store.indexStats() };
      if (a === "decay-dry") return { ok: true, action: a, counts: store.decaySweep({ dryRun: true }).counts };
      if (a === "rebuild") return { ok: true, action: a, ...store.reconcile() };
      if (a === "decay") return { ok: true, action: a, counts: store.decaySweep({ dryRun: false }).counts };
      if (a === "cleantrash") return { ok: true, action: a, removed: store.cleanTrash(30) };
      return { ok: false, code: "BAD_ARGS" };
    },
    configSchema: () => CONFIG_SCHEMA,
    getConfig: () => {
      const cfg = api.loadConfig();
      const masked = JSON.parse(JSON.stringify(cfg));
      if (masked?.extractor?.apiKey) masked.extractor.apiKey = api.maskKey?.(masked.extractor.apiKey) ?? "…";
      const keyInfo = api?.resolveApiKey?.() || { key: "", source: null };
      return {
        config: masked,
        schema: CONFIG_SCHEMA,
        security: {
          plaintextKey: Boolean(cfg.extractor?.apiKey && !cfg.extractor?.apiKeyEnv),
          apiTokenEnabled: Boolean(process.env.DSH_MEMORY_API_TOKEN),
          apiKeyConfigured: Boolean(keyInfo.key),
          apiKeySource: keyInfo.source || null,
        },
      };
    },
    setConfig: (patch) => {
      // 2026-11-19：面板可填 Key（明文存 config.json，0600）；取用优先级仍是 环境变量 → apiKeyEnv → config.json
      const rawKey = getPath(patch ?? {}, "extractor.apiKey");
      const writingKey = rawKey !== undefined && String(rawKey) !== "" && !isMaskedSecret({ key: "extractor.apiKey", type: "secret" }, rawKey);
      const next = {};
      // 客户端把 GET 得到的掩码原样回传时跳过该字段，避免把真 key 覆盖成 sk-…abcd
      const skipped = [];
      for (const field of CONFIG_SCHEMA) {
        const v = getPath(patch ?? {}, field.key);
        if (v === undefined) continue;
        if (isMaskedSecret(field, v)) {
          skipped.push(field.key);
          continue;
        }
        setPath(next, field.key, field.type === "number" ? Number(v) : field.type === "bool" ? Boolean(v) : v);
      }
      const saved = api.saveConfig(next);
      const masked = JSON.parse(JSON.stringify(saved));
      if (masked?.extractor?.apiKey) masked.extractor.apiKey = api.maskKey?.(masked.extractor.apiKey) ?? "…";
      return { config: masked, schema: CONFIG_SCHEMA, skipped, plaintextKeyWritten: Boolean(writingKey), restartRequired: Object.keys(next).includes("root") };
    },
    pickDirectory: () => pickDirectory(),
    pickExportPath: (name) => pickSavePath(name),
    openFolder: (path) => {
      const target = path || api.root;
      if (!within(target)) return { ok: false, code: "OUTSIDE_ROOT" };
      return openFolder(target);
    },
    exportFacts: (path) => {
      const target = path || join(api.root, "exports", `memory-${Date.now()}.jsonl`);
      if (!within(target)) return { ok: false, code: "OUTSIDE_ROOT" };
      return exportFacts(store, target);
    },
  };

  try {
    ctx.provide?.("memory.service", service);
  } catch {
    /* 老版本 ctx 没有 provide */
  }

  const routes = [
    ["/stats", "GET", () => service.stats()],
    ["/overview", "GET", () => service.overview()],
    ["/list", "POST", (b) => service.list(b)],
    ["/pending", "GET", () => service.pending()],
    ["/approve", "POST", (b) => service.approve(String(b?.id ?? ""))],
    ["/reject", "POST", (b) => service.reject(String(b?.id ?? ""))],
    ["/delete", "POST", (b) => service.softDelete(String(b?.id ?? ""))],
    ["/restore", "POST", (b) => service.restore(String(b?.id ?? ""))],
    // T1：staged 采纳入口（单个 / 全部高置信）
    ["/staged-approve", "POST", (b) => service.stagedApprove(String(b?.id ?? ""))],
    ["/staged-approve-high", "POST", (b) => service.stagedApproveHigh(b?.minConfidence)],
    ["/maintenance", "POST", (b) => service.maintenance(b?.action)],
    ["/config", "GET", () => service.getConfig()],
    ["/config", "POST", (b) => service.setConfig(b)],
    ["/dialog/dir", "POST", () => service.pickDirectory()],
    ["/dialog/export", "POST", (b) => service.pickExportPath(b?.name)],
    ["/open", "POST", (b) => service.openFolder(b?.path)],
    ["/open-env", "POST", () => openEnvDialog()],
    ["/export", "POST", (b) => service.exportFacts(b?.path)],
    ["/diag", "GET", () => service.diag()], // 2026-11-17（A5）：path 是否真由本表注册，取决于 index.js 常驻端点有没有先 claim
    ["/browse", "POST", (b) => service.browse(b)],
    ["/pin", "POST", (b) => service.pin(b?.id, b?.pinned)],
    // 2026-12-09（面板可改）：编辑 / 台账 / 归一 / 检索调试 / 技能 / 审计
    ["/update", "POST", (b) => service.update(b?.id, b?.patch)],
    ["/fact", "POST", (b) => service.fact(b?.id)],
    ["/ledger", "POST", (b) => service.ledger(b)],
    ["/ledger-update", "POST", (b) => service.ledgerUpdate(b)],
    ["/normalize", "POST", (b) => service.normalize(b)],
    ["/probe", "POST", (b) => service.probe(b)],
    ["/skill", "POST", (b) => service.skill(b)],
    ["/audit", "GET", () => service.audit()],
    // 2026-12-09（面板接线）：线索引 / 睡眠作业 / 归档事实与批量恢复
    ["/units", "GET", () => service.units()],
    ["/sleep", "GET", () => service.sleep()],
    ["/archived", "GET", (q) => service.archived(q)],
    ["/restore-archived", "POST", (b) => service.restoreArchived(b?.ids)],
  ];

  /** 读一个 JSON 请求体（1 MiB 上限）。 */
  const readJsonBody = (req) =>
    new Promise((res, rej) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          rej(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (!chunks.length) return res({});
        try {
          res(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          rej(new Error(`invalid JSON body: ${error?.message ?? error}`));
        }
      });
      req.on("error", rej);
    });

  /** GET 查询参数（/archived?limit=50&q=…）：解析失败返回空对象，不抛。 */
  const queryOf = (rawUrl) => {
    try {
      const out = {};
      const u = new URL(String(rawUrl || ""), "http://local");
      for (const [k, v] of u.searchParams) out[k] = v;
      return out;
    } catch {
      return {};
    }
  };

  /** 写出响应；连接已断时静默。 */
  const send = (res, status, body, type) => {
    try {
      res.writeHead(status, { "content-type": type ?? "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(body);
    } catch {
      /* 连接已断 */
    }
  };
  const sendJson = (res, status, payload) => send(res, status, JSON.stringify(payload));

  /** 挂到宿主 webServer 上（ctx.webServer.register）；幂等。 */
  const mount = (web) => {
    if (MOUNT_STATE.mounted || MOUNT_STATE.trying) return;
    const register = web?.register?.bind(web) ?? web?.webServer?.register?.bind(web);
    if (typeof register !== "function") {
      MOUNT_STATE.reason = "webServer 服务不可用（宿主未暴露 register）";
      return;
    }
    MOUNT_STATE.trying = true;
    const ok = [];
    const failures = [];
    const put = (route) => {
      // 2026-11-17（A5）：/diag 等已被 index.js 常驻端点 claim 的 path 不再重复注册
      // （宿主同 path 二次注册会覆盖/抛错，见下方 byPath 注释）。单测里没有 index.js 抢先 claim，
      // 这里照常注册，路由表仍然是自洽的。
      if (isDiagClaimed(route.path)) {
        MOUNT_STATE.skipped = [...(MOUNT_STATE.skipped ?? []), route.path];
        return;
      }
      if (route.path === API_PREFIX + "/diag") claimDiagPath(route.path);
      try {
        const dispose = register(route);
        ok.push(route.path);
        // 与宿主约定一致（对照 dsh-switchman）：注册返回的 disposer 交给 ctx.effect 管理，
        // 插件卸载/热重载时才不会留下悬挂路由。
        if (typeof dispose === "function") {
          try {
            ctx.effect?.(() => dispose);
          } catch {
            /* 无 effect 能力的宿主忽略 */
          }
        }
      } catch (error) {
        failures.push({ path: route.path, error: String(error?.message ?? error) });
      }
    };

    // 独立页面兜底（面板之外也能直接用 /api/dsh-memory/ui 打开）
    put({
      kind: "exact",
      path: API_PREFIX + "/ui",
      handler: (_req, res) => {
        try {
          send(res, 200, readFileSync(UI_HTML, "utf8"), "text/html; charset=utf-8");
        } catch (error) {
          send(res, 500, `记忆库页面不可用：${String(error?.message ?? error)}`, "text/plain; charset=utf-8");
        }
      },
    });

    const byPath = new Map();
    for (const [path, method, run] of routes) {
      const key = API_PREFIX + path;
      const entry = byPath.get(key) ?? new Map();
      entry.set(method, run);
      byPath.set(key, entry);
    }

    // 一条 path 只注册一次（宿主按 path 建索引，同 path 二次注册会覆盖/抛错），
    // method 在 handler 里分派。
    for (const [fullPath, runners] of byPath) {
      const allow = [...runners.keys()].join(", ");
      put({
        kind: "exact",
        path: fullPath,
        handler: async (req, res) => {
          try {
            const run = runners.get(req.method);
            if (typeof run !== "function") {
              // 头必须在 writeHead 之前设，否则无效
              try {
                res.setHeader?.("allow", allow);
              } catch {
                /* ignore */
              }
              sendJson(res, 405, { ok: false, message: `method not allowed: ${req.method}` });
              return;
            }
            // GET 也带查询参数：/archived?limit=50&q=…（其它 GET 路由忽略入参）
            const body = req.method === "POST" ? await readJsonBody(req) : queryOf(req.url);
            // 2026-11-19（second batch）：同源校验——浏览器跨站请求带 Origin 时必须与 Host 一致；
            // curl/测试无 Origin 时放行，避免把本地只读工具链一起挡掉。
            const origin = String(req.headers?.origin ?? "");
            if (origin) {
              let same = false;
              try {
                // 只比 hostname，忽略端口：面板/反代常见 5173 → 1234 的跨端口同源部署。
                same = new URL(origin).hostname === new URL(`http://${req.headers?.host ?? ""}`).hostname;
              } catch {
                same = false;
              }
              if (!same) {
                sendJson(res, 403, { ok: false, code: "BAD_ORIGIN" });
                return;
              }
            }
            // 2026-11-19（security batch）：可选 token——设了 DSH_MEMORY_API_TOKEN 后，
            // 无 Origin 的本地调用必须带 x-dsh-memory-token；但同源面板（带 x-dsh-memory-panel
            // 或浏览器 Sec-Fetch-Site/Referer）放行，避免把设置页自己 401 掉。
            const token = String(process.env.DSH_MEMORY_API_TOKEN ?? "");
            const panel = String(req.headers?.["x-dsh-memory-panel"] ?? "");
            const site = String(req.headers?.["sec-fetch-site"] ?? "");
            const referer = String(req.headers?.referer ?? "");
            let sameBrowser = site === "same-origin" || site === "none";
            try {
              if (referer) {
                sameBrowser = sameBrowser || new URL(referer).hostname === new URL(`http://${req.headers?.host ?? ""}`).hostname;
              }
            } catch {
              /* 非法 Referer 不当作同源 */
            }
            if (token && !origin && panel !== "1" && !sameBrowser && String(req.headers?.["x-dsh-memory-token"] ?? "") !== token) {
              sendJson(res, 401, { ok: false, code: "BAD_TOKEN" });
              return;
            }
            const data = await run(body);
            // 业务失败也用 200 返：前端按 {ok, code} 判；只有异常才是 500。
            sendJson(res, 200, { ok: !(data && data.ok === false), data });
          } catch (error) {
            sendJson(res, 500, { ok: false, message: String(error?.message ?? error) });
          }
        },
      });
    }

    MOUNT_STATE.trying = false;
    MOUNT_STATE.routes = ok.length;
    MOUNT_STATE.failures = failures;
    MOUNT_STATE.at = new Date().toISOString();
    MOUNT_STATE.mounted = ok.length > 0;
    MOUNT_STATE.reason = ok.length > 0 ? `已挂载 ${ok.length} 条路由` : "所有路由注册都被宿主拒绝";
    try {
      api.log?.(
        `${API_PREFIX}：${MOUNT_STATE.reason}` +
          (failures.length ? `；失败 ${failures.length} 条：${failures.map((f) => `${f.path} ← ${f.error}`).join(" | ")}` : ""),
      );
    } catch {
      /* ignore */
    }
  };

  // web 载体可能晚于本插件就绪：先直接取，取不到再用 cordis 的 inject 等它出现。
  try {
    mount(ctx.get?.("webServer") ?? ctx.webServer);
  } catch {
    /* ignore */
  }
  if (!MOUNT_STATE.mounted && typeof ctx.inject === "function") {
    try {
      ctx.inject(["webServer"], (c) => mount(c?.webServer ?? c?.get?.("webServer")));
    } catch (error) {
      MOUNT_STATE.reason = "webServer 注入失败：" + String(error?.message ?? error);
    }
  }

  if (!MOUNT_STATE.mounted) {
    try {
      api.log?.(`面板接口未挂载（${API_PREFIX}/* 会 404）：${MOUNT_STATE.reason}`);
    } catch {
      /* ignore */
    }
  }

  return service;
}

export const __internal = { pageRows, statsOf, CONFIG_SCHEMA, getPath, setPath, auditOf, ledgerRowsOf, probeOf, unitsOf, sleepOf, archivedOf, restoreArchivedOf };