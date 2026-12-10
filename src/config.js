// 配置：默认值、加载/保存、v1→v2 迁移、密钥解析与遮蔽。
// 所有阈值集中在这里，index.js 只负责用。
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SCHEMA_VERSION = 2;

export const DEFAULTS = {
  schema_version: SCHEMA_VERSION,
  root: "",
  ui: { lang: "auto" },
  gate: "assist", // off | shadow | assist
  // 2026-11-13（S1/S2，用户要求多注入 + 降噪）：hits 6→10、hitsChars 800→1200、
  // sessionInjects 6→20、rulesChars 800→1000；新增注入侧相关性下限与 auto 类单轮上限。
  // 2026-11-19（降噪后）：hits 是**上限**不是下限，阈值挡完噪声后放宽 10→12；工具侧 limit 同步 12。
  hits: 12,
  hitsChars: 1200,
  rulesChars: 1100,
  sessionInjects: 20,
  sessionInjectWindow: 40,
  hitMinRel: 0.28, // 注入侧相关度下限（连续分，0 关闭），低于此值的命中不进 <memory_hits>
  autoMaxPerTurn: 2, // 单轮最多带几条 source_type=auto 的命中（0 表示不限）
  toolMinRel: 0.22, // 工具侧（memory_search）相关度下限；与 hitMinRel 分开，便于单独调
  // 2026-11-13（S1）：L0 硬约束层，取用户拍板类事实，每轮必带、不占 sessionInjects 配额
  rules: { enabled: true, max: 10, charsEach: 40 },
  // 2026-12-09（units）：线模型与场景路由。units.enabled=false → sceneOf 返回空表，等价未接补丁。
  units: {
    enabled: true,
    indexDir: "D:\\dsh-repo\\units",
    activeWindowDays: 14,
    maxActiveLines: 2,
    charsEach: 100,
  },
  scene: { enabled: true, injectCharsMax: 900 },
  // 2026-12-09（P1）：注入总预算 + 读时去冗余。两个 enabled 各自独立，全关 = 回到 hitsChars/rulesChars 旧口径
  // maxChars 900 = 常驻卡 + 命中块；台账 ledgerChars 另计（日志里分开记）
  inject: { enabled: true, maxChars: 900, cardChars: 480, ledgerChars: 100, minHits: 2, valueChars: 80 },
  diversify: { enabled: true, maxPerSubject: 2, simMax: 0.85, simN: 3 },
  extractor: {
    enabled: false,
    baseURL: "",
    model: "",
    apiKey: "",
    apiKeyEnv: "",
    maxFactsPerTurn: 5,
    timeoutMs: 20000,
  },
  // 2026-12-09（P2）：写入硬闸。off 时 gateFact 第一行即 pass，行为回到改动前。
  // 不能叫顶层 gate：那是注入闸门（off|shadow|assist），同名会互相误关（详案 §3.3）。
  extract: { gate: "on" }, // on | off；gateEnabled 也认 extractor.gate，兼容两种写法
  promote: { enabled: true, minAtoms: 5 },
  link: {
    enabled: true,
    maxOut: 10,
    similarMin: 0.82,
    similarTop: 3,
    sameFactCos: 0.8,
    sameEpisode: 0.8,
    sameSession: 0.45,
    expandHits: 3,
    expandTop: 2,
    expandChars: 140,
    expandMinCos: 0.35, // 关联邻居与查询的 cos 底噪
  },
  decay: {
    enabled: true,
    auto: true,
    tauDays: 45,
    archiveDays: 90,
    archiveBelow: 0.18,
    maxPerCluster: 8,
    archivedFactor: 0.5,
    touchThrottleMs: 60000,
    subjectOverrides: { assistant: { tauDays: 20, archiveDays: 30 } },
  },
  abstract: {
    enabled: true,
    auto: false,
    minAtoms: 4,
    sample: 12,
    maxPerRun: 3,
    staleAfter: 2,
    autoPerSweep: 2,
    staleWeight: 0.8,
    llm: { model: "", baseURL: "", apiKey: "", timeoutMs: 30000 },
  },
  replay: { enabled: true, auto: false, maxAttempts: 3, settleAfter: 2, perRun: 20, maxCalls: 5 },
  // 2026-11-19（second batch）：staged 草稿的自动出口——超 TTL 归档（可恢复），不删。
  staged: { ttlDays: 30 },
  // 2026-11-17（T2）：睡眠调度。后台维护作业（向量/抽取/遗忘+抽象/重放）只在
  // 「用户久未活动 + 夜间窗口」里跑；enabled=false 即回到「打开就跑」之外的完全不跑。
  sleep: {
    enabled: true,
    idleMin: 30, // 距最后一次活动（meta.last_active_at）≥ 这么多分钟才算空闲
    window: ["01:00", "06:00"], // 本地时间区间，支持跨零点（如 ["23:00","04:00"]）
    maxCallsPerNight: 8, // 本夜最多跑几个作业（一轮最多 4 个：向量/抽取/维护/重放）
    // 2026-12-09（sleep 优化）：窗口外补跑与单轮节流；缺省值保持旧行为
    catchUpHours: 20, // 距上次成功 ≥ 这么多小时且空闲，允许窗口外补跑 local 级作业（不占当夜额度）
    tickMs: 300000, // 睡眠调度轮询间隔（5 分钟）
    maxPassMs: 900000, // 单轮最多占用时长（15 分钟）
    maxLlmCallsPerNight: 24, // 单夜 LLM 级作业（extract/abstract/replay）最大调用
  },
  budget: { monthlyYuan: 20, costPerCallYuan: 0.005 },
  // 2026-11-11 索引地基：两者任一置 false 即回到旧行为（LIKE 兜底 / RRF 排序）
  fts: { enabled: true, dualColumn: true },
  // 2026-11-19（降噪 B）：bmScale 控制 -bm25 的饱和速度；vecBase/vecSpan 把 cos 映射到 0-1
  // 校准值（§6.3 实测 + 回归集 24 条）：bmScale 3→28、vecBase 0.35→0.4 压噪声；wBm25 0.45→0.35、wVec 0.4→0.55 提高 cos 权重
  fusion: { enabled: true, wBm25: 0.35, wVec: 0.55, wStrength: 0.1, bmScale: 28, vecBase: 0.4, vecSpan: 0.45 },
  // memory_get 取原文才回流（2026-11-17 T0 后注入不再写分）；纯检索不写（尊重 2026-11-10 的只读决定）
  recallWriteback: { enabled: true, weight: 0.5, top: 3 },
};

export function configPath(root) {
  return join(root, "config.json");
}

export function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    const cur = base?.[k];
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)) {
      out[k] = deepMerge(cur, v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function readJson(path) {
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

/**
 * 读配置：缺文件写默认；旧版（无 schema_version）自动迁移到 v2；坏 JSON 回退默认并告警。
 * @returns {{config:object, warnings:string[]}}
 */
export function loadConfig(root) {
  const warnings = [];
  const path = configPath(root);
  let raw = null;
  if (!existsSync(path)) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(DEFAULTS, null, 2), "utf8");
      chmodSync(path, 0o600);
    } catch (error) {
      warnings.push(`无法创建 config.json：${String(error?.message ?? error)}`);
    }
    return { config: { ...DEFAULTS }, warnings };
  }
  try {
    raw = readJson(path);
  } catch (error) {
    warnings.push(`config.json 解析失败，已回退默认值：${String(error?.message ?? error)}`);
    // 不要静默覆盖坏文件：留一份 .bad 方便人工修
    try {
      copyFileSync(path, `${path}.bad`);
      warnings.push(`坏配置已备份到 ${path}.bad`);
    } catch {
      /* ignore */
    }
    return { config: { ...DEFAULTS }, warnings };
  }
  const merged = deepMerge(DEFAULTS, raw ?? {});
  // 版本号要读原始文件：merged 里已有默认的 schema_version，不能用它判断
  const version = Number(raw?.schema_version) || 1;
  if (version < SCHEMA_VERSION) {
    warnings.push(`配置从 v${version} 迁移到 v${SCHEMA_VERSION}`);
  }
  if (String(merged.gate) === "enforce") {
    merged.gate = "assist";
    warnings.push("gate=enforce 已并入 assist，已自动改写");
  }
  merged.schema_version = SCHEMA_VERSION;
  // 迁移结果回写一次（放在所有改写之后），避免每次 load 都重复迁移/重复告警
  if (version < SCHEMA_VERSION) {
    try {
      writeFileSync(path, JSON.stringify(merged, null, 2), "utf8");
      chmodSync(path, 0o600);
    } catch (error) {
      warnings.push(`配置回写失败：${String(error?.message ?? error)}`);
    }
  }
  if (merged.extractor && merged.extractor.apiKey) {
    warnings.push("config.json 内存在明文 apiKey，建议改用环境变量 DSH_MEMORY_API_KEY");
  }
  if (merged.extractor && merged.extractor.enabled && (!merged.extractor.baseURL || !merged.extractor.model)) {
    warnings.push("extractor.enabled=true 但缺少 baseURL/model，LLM 抽取不会生效");
  }
  return { config: merged, warnings };
}

/** 原子保存：深合并 + 临时文件 + rename + 0600。 */
export function saveConfig(root, patch) {
  const { config } = loadConfig(root);
  const next = deepMerge(config, patch ?? {});
  next.schema_version = SCHEMA_VERSION;
  const path = configPath(root);
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上可能不生效 */
  }
  renameSync(tmp, path);
  return next;
}

/** 密钥优先级：DSH_MEMORY_API_KEY > config.extractor.apiKeyEnv 指向的 env > config.extractor.apiKey。 */
export function resolveApiKey(config, env = process.env) {
  const direct = env && env.DSH_MEMORY_API_KEY ? String(env.DSH_MEMORY_API_KEY) : "";
  if (direct) return { key: direct, source: "env" };
  const named = config?.extractor?.apiKeyEnv ? env?.[config.extractor.apiKeyEnv] : "";
  if (named) return { key: String(named), source: "env" };
  const fromFile = config?.extractor?.apiKey ? String(config.extractor.apiKey) : "";
  if (fromFile) return { key: fromFile, source: "file" };
  return { key: "", source: null };
}

export function maskKey(key) {
  const s = String(key ?? "");
  if (!s) return "";
  if (s.length <= 8) return "…";
  return `${s.slice(0, 3)}…${s.slice(-4)}`;
}