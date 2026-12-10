// 线模型（units）与场景路由回归：只测纯函数 + 真产物自校验
// 运行：node test/units.mjs
// 口径来源：D:\dsh-repo\dialogues\2026-12-09-memory-v2\patch-units.md §4/§5/§7/§9/§11/§12
// 注意：下面「纯函数」段是 index.js 待内联版（patch-units.md §10.2 第一处）的**规范实现**，
//       与 D:\dsh-repo\scripts\units-scan.ps1 的 slug/剪枝/打分/处置必须逐字同口径。
import { strict as A } from "node:assert";
import { existsSync, readFileSync } from "node:fs";

let pass = 0;
const ok = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}: ${error.message}`);
    process.exitCode = 1;
  }
};

// ---------------- 纯函数（规范实现） ----------------

// §5.3 slug 归一：小写 → 非 [a-z0-9] 折叠成 '-' → 去首尾 '-'；空则回退 unit-xxxx
function normalizeSlug(raw) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `unit-${Math.random().toString(16).slice(2, 8)}`;
}

// §5.2 剪枝名单：与 units-scan.ps1 的 $PruneExact 逐字一致
const PRUNED_EXACT = [
  "node_modules", ".git", "models", "site-packages", "venv", ".venv", ".pnpm-store",
  "trash", "backup", "_dshsrv2", ".plugin-work", "WindowsApps", "DeliveryOptimization",
  "__pycache__", ".context-budget", "dist-info",
];
function isPruned(fullPath) {
  // 逐段判：C:\Program Files\NodeJS 的叶子是 NodeJS，只看叶子会漏
  const segs = String(fullPath ?? "").split(/[\\/]/).filter(Boolean);
  for (const seg of segs) {
    if (/^[A-Za-z]:$/.test(seg)) continue;
    if (PRUNED_EXACT.includes(seg)) return true;
    if (seg.startsWith("_")) return true;   // §5.5：_pkg* / _dshsrv2 / _template
    if (seg.startsWith(".")) return true;   // .tmp / .tmp-asar / .repro / .snapshots
    if (/^Program Files/i.test(seg)) return true;
  }
  return false;
}

// §5.4 打分
function scoreOf(sig) {
  const s = sig ?? {};
  let score = 0;
  if (s.git) score += 3;
  if (s.manifest) score += 3;
  if (s.readme) score += 2;
  if (s.hasSrcDir) score += 2;
  if (s.ci) score += 1;
  if ((Number(s.codeFiles) || 0) >= 5) score += 1;
  return score;
}

// §5.4 处置分档
function dispositionOf(score, codeFiles) {
  if (score >= 8 && codeFiles >= 10) return "card-now";
  if (score >= 5) return "card-2nd";
  return "index-only";
}

// §7.1 判定顺序：线命中(engineering/study/ops) → tooling → meta → life → general
const normPath = (p) => String(p ?? "").replace(/\\/g, "/").toLowerCase();
function matchByCwd(units, cwdPath) {
  const cwd = normPath(cwdPath);
  if (!cwd) return null;
  for (const u of units) {
    if (!u) continue;
    for (const prefix of u.cwd_prefixes ?? []) {
      const pre = normPath(prefix);
      if (pre && (cwd === pre || cwd.startsWith(pre + "/"))) return u;
    }
  }
  return null;
}
function matchByKeywords(units, lowered) {
  if (!lowered) return null;
  for (const u of units) {
    if (!u) continue;
    for (const k of u.keywords ?? []) {
      const kw = String(k ?? "").toLowerCase();
      if (kw && lowered.includes(kw)) return u;
    }
  }
  return null;
}
function pickScene(queryText, cwdPath, table, scenes) {
  const units = Array.isArray(table?.units) ? table.units : [];
  const lowered = String(queryText ?? "").toLowerCase();
  const cwdHit = matchByCwd(units, cwdPath);
  if (cwdHit) return { scene: cwdHit.kind, unit: cwdHit.slug };
  const keyHit = matchByKeywords(units, lowered);
  if (keyHit) return { scene: keyHit.kind, unit: keyHit.slug };
  const hasAny = (list) => (list ?? []).some((w) => w && lowered.includes(String(w).toLowerCase()));
  if (hasAny(scenes.verbs)) return { scene: "tooling", unit: "" };
  if (hasAny(scenes.metaWords)) return { scene: "meta", unit: "" };
  if (String(queryText ?? "").length < (Number(scenes.lifeMaxChars) || 12)) return { scene: "life", unit: "" };
  return { scene: "general", unit: "" };
}

// §7.1 长度修正 + §11 floor
function floorFor(scenes, scene, queryLength) {
  const table = scenes?.scenes ?? {};
  const row = table[scene] ?? {};
  let floor = Number(row.relMin);
  if (!Number.isFinite(floor)) floor = 0.28;
  const adj = scenes?.lengthAdj ?? {};
  const len = Number(queryLength) || 0;
  if (len < 8) floor += Number(adj.lt8 ?? -0.04);
  if (len >= 20) floor += Number(adj.gte20 ?? 0.04);
  const min = Number(adj.clampMin ?? 0.15);
  const max = Number(adj.clampMax ?? 0.4);
  if (floor < min) return min;
  if (floor > max) return max;
  return Number(floor.toFixed(4));
}

// §9 生命周期状态机（今天用固定字符串，测试才可重复）
function dayDiff(fromISO, todayISO) {
  const a = Date.parse(`${String(fromISO).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(todayISO).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}
function statusOf(lastProgressISO, todayISO, policy) {
  const days = dayDiff(lastProgressISO, todayISO);
  if (days === null || days < 0) return "candidate";
  if (days <= (policy.activeWindowDays ?? 14)) return "active";
  if (days <= (policy.dormantWindowDays ?? 90)) return "dormant";
  return "archived";
}

// §7.2/§9 活跃线必注：最近 N 天有进度、最多 max 条、每条 ≤charsEach
function activeUnits(units, todayISO, scenes) {
  const win = Number(scenes?.activeUnits?.windowDays ?? 14);
  const max = Number(scenes?.activeUnits?.max ?? 2);
  const cap = Number(scenes?.activeUnits?.charsEach ?? 100);
  return (Array.isArray(units) ? units : [])
    .filter((u) => {
      const days = dayDiff(u.last_progress_at, todayISO);
      return days !== null && days >= 0 && days <= win;
    })
    .sort((a, b) => String(b.last_progress_at).localeCompare(String(a.last_progress_at)))
    .slice(0, max)
    .map((u) => {
      const line = `线 ${u.slug} · ${u.kind} · 阶段：${u.current_stage ?? ""} · 下一步：${u.next_step ?? ""}`;
      return line.length <= cap ? line : `${line.slice(0, cap - 1)}…`;
    });
}

// §9 进度行解析："2026-12-07 产出《…》" → { date, text }
function parseProgressLine(line) {
  const m = /^(\d{4}-\d{2}-\d{2})\s+(.+)$/.exec(String(line ?? "").trim());
  if (!m) return null;
  return { date: m[1], text: m[2].trim() };
}

// ---------------- 夹具 ----------------
const UNIT_CSP = {
  slug: "csp-2026", kind: "study", current_stage: "DFS 已讲未独立写", next_step: "BFS 独立题",
  keywords: ["csp", "xdoj", "模考"], cwd_prefixes: ["D:\\学习资料\\Downloads\\csp"],
  last_progress_at: "2026-12-07", status: "active",
};
const UNIT_MEM = {
  slug: "dsh-memory", kind: "engineering", current_stage: "P0 评测集", next_step: "gold.jsonl",
  keywords: ["记忆", "dsh-memory", "注入"], cwd_prefixes: ["D:\\学习资料\\Downloads\\无聊\\dsh-memory"],
  last_progress_at: "2026-12-09", status: "active",
};
const UNIT_OLD = {
  slug: "qqbot", kind: "ops", current_stage: "搁置", next_step: "重连协议端",
  keywords: ["机器人", "napcat"], cwd_prefixes: ["D:\\tools\\napcat"],
  last_progress_at: "2026-11-01", status: "dormant",
};
const TABLE = { version: 1, units: [UNIT_CSP, UNIT_MEM, UNIT_OLD] };
const SCENES = {
  order: ["engineering", "study", "ops", "tooling", "meta", "life", "general"],
  scenes: {
    engineering: { relMin: 0.22, budget: 500 }, study: { relMin: 0.22, budget: 500 },
    ops: { relMin: 0.22, budget: 500 }, tooling: { relMin: 0.22, budget: 400 },
    meta: { relMin: 0.2, budget: 500 }, life: { relMin: 0.32, budget: 200 },
    general: { relMin: 0.28, budget: 350 },
  },
  verbs: ["做", "写", "生成", "转", "压缩", "抓", "下载", "读", "解析", "提交", "截图", "部署", "发布"],
  metaWords: ["记忆", "插件", "规则", "配置", "注入", "面板", "台账", "评审"],
  lifeMaxChars: 12,
  lengthAdj: { lt8: -0.04, gte20: 0.04, clampMin: 0.15, clampMax: 0.4 },
  activeUnits: { windowDays: 14, max: 2, charsEach: 100 },
  policy: { activeWindowDays: 14, dormantWindowDays: 90 },
};

// ---------------- 用例 ----------------
console.log("units 纯函数：");

ok("slug 归一：小写、非字母数字折叠成 -、中文叶子回退 unit-*", () => {
  A.equal(normalizeSlug("Dsh-Memory"), "dsh-memory");
  A.equal(normalizeSlug("  Team Playbook  "), "team-playbook");
  A.equal(normalizeSlug("a--b__c"), "a-b-c");
  A.ok(normalizeSlug("无聊").startsWith("unit-"));
  A.ok(normalizeSlug("").startsWith("unit-"));
});

ok("剪枝：_dshsrv2/.repro/.tmp-asar/node_modules/WindowsApps 剪；正常项目名不剪", () => {
  for (const p of [
    "D:\\学习资料\\Downloads\\无聊\\_dshsrv2",
    "D:\\学习资料\\Downloads\\无聊\\_pkg-x",
    "D:\\学习资料\\Downloads\\无聊\\.repro",
    "D:\\x\\.tmp-asar",
    "D:\\x\\node_modules",
    "C:\\Program Files\\NodeJS",
    "D:\\x\\DeliveryOptimization",
  ]) A.equal(isPruned(p), true, `应剪：${p}`);
  for (const p of ["D:\\dsh-repo", "D:\\学习资料\\Downloads\\无聊\\team-playbook-plugin", "D:\\学习资料\\Downloads\\csp"]) {
    A.equal(isPruned(p), false, `不该剪：${p}`);
  }
  // 剪枝按路径逐段判：父目录 `.repro` 命中，深层子目录也随之整棵剪掉
  A.equal(isPruned("D:\\x\\.repro\\dshhome2"), true);
});

ok("打分：git+manifest+readme+src+ci+code≥5 = 12；只有 git = 3", () => {
  A.equal(scoreOf({ git: true, manifest: true, readme: true, hasSrcDir: true, ci: true, codeFiles: 20 }), 12);
  A.equal(scoreOf({ git: true, codeFiles: 0 }), 3);
  A.equal(scoreOf({ manifest: true, codeFiles: 25 }), 4);
  A.equal(scoreOf({}), 0);
});

ok("处置分档：12/12→card-now；9/5→card-2nd；3/0→index-only", () => {
  A.equal(dispositionOf(12, 12), "card-now");
  A.equal(dispositionOf(9, 5), "card-2nd");
  A.equal(dispositionOf(8, 9), "card-2nd"); // 分够但代码不足 10 → 第二次触碰才 active
  A.equal(dispositionOf(3, 0), "index-only");
  A.equal(dispositionOf(6, 14), "card-2nd");
});

ok("路由：关键词命中线 → study/csp", () => {
  A.deepEqual(pickScene("继续学 CSP", "", TABLE, SCENES), { scene: "study", unit: "csp-2026" });
});

ok("路由：cwd 命中优先于关键词（同一句里 csp 词 + memory 词，看 cwd）", () => {
  A.deepEqual(
    pickScene("记忆插件那件事先放放，继续 csp", "D:\\学习资料\\Downloads\\csp\\dfs-lab", TABLE, SCENES),
    { scene: "study", unit: "csp-2026" },
  );
  A.deepEqual(
    pickScene("把这份 PDF 转成图片", "D:\\学习资料\\Downloads\\无聊\\dsh-memory\\src", TABLE, SCENES),
    { scene: "engineering", unit: "dsh-memory" },
  );
});

ok("路由：动作词 → tooling（无线索命中时）", () => {
  A.deepEqual(pickScene("把这份 PDF 转成图片", "", TABLE, SCENES), { scene: "tooling", unit: "" });
});

// 冲突口径（patch-units §12.1 vs §7.1）：§12.1 把「记忆注入太吵」当 meta，
// 但「记忆/注入」是 dsh-memory 的关键词，按 §7.1「线命中优先」应判 engineering/dsh-memory。
// 裁决：以 §7.1 为准（§14 风险表也要求线命中优先于动作词/场景词）。meta 用不含线关键词的句子测。
ok("路由：meta（句子不撞线关键词时才轮到 meta）", () => {
  A.deepEqual(pickScene("这套规则和配置该怎么分工", "", TABLE, SCENES), { scene: "meta", unit: "" });
  A.deepEqual(pickScene("记忆注入太吵", "", TABLE, SCENES), { scene: "engineering", unit: "dsh-memory" });
});

ok("路由：闲聊 <12 字 → life；兜底 → general", () => {
  A.deepEqual(pickScene("今天好累", "", TABLE, SCENES), { scene: "life", unit: "" });
  A.deepEqual(pickScene("帮我想想这个问题怎么办比较好", "", TABLE, SCENES), { scene: "general", unit: "" });
});

ok("阈值长度修正：study 6/12/24 字 = relMin-0.04 / relMin / relMin+0.04，并夹在 [0.15,0.40]", () => {
  const base = SCENES.scenes.study.relMin; // 0.22
  A.equal(floorFor(SCENES, "study", 6), Number((base - 0.04).toFixed(4)));
  A.equal(floorFor(SCENES, "study", 12), base);
  A.equal(floorFor(SCENES, "study", 24), Number((base + 0.04).toFixed(4)));
  A.equal(floorFor(SCENES, "life", 4), 0.28); // 0.32-0.04
  A.equal(floorFor(SCENES, "life", 30), 0.36); // 0.32+0.04
  const tight = { ...SCENES, scenes: { ...SCENES.scenes, x: { relMin: 0.12 } } };
  A.equal(floorFor(tight, "x", 6), 0.15, "下夹 0.15（0.12-0.04=0.08）");
  const loose = { ...SCENES, scenes: { ...SCENES.scenes, y: { relMin: 0.39 } } };
  A.equal(floorFor(loose, "y", 24), 0.4, "上夹 0.40（0.39+0.04=0.43）");
});

ok("活跃线：14 天内必注、最多 2 条、每条 ≤100 字；15 天不注", () => {
  const lines = activeUnits(TABLE.units, "2026-12-09", SCENES);
  A.equal(lines.length, 2);
  A.ok(lines[0].includes("dsh-memory"), "最近的排第一");
  A.ok(lines.some((l) => l.includes("csp-2026")));
  A.ok(!lines.some((l) => l.includes("qqbot")), "休眠线不注入");
  for (const l of lines) A.ok(l.length <= 100, `超长：${l.length}`);
  const later = activeUnits(TABLE.units, "2026-12-24", SCENES); // csp 17 天、memory 15 天
  A.equal(later.length, 0);
});

ok("生命周期状态机：0/13/14 天 active，15/90 天 dormant，91 天 archived，无进度 candidate", () => {
  const pol = SCENES.policy;
  A.equal(statusOf("2026-12-09", "2026-12-09", pol), "active");
  A.equal(statusOf("2026-11-26", "2026-12-09", pol), "active"); // 13 天
  A.equal(statusOf("2026-11-25", "2026-12-09", pol), "active"); // 14 天（含）
  A.equal(statusOf("2026-11-24", "2026-12-09", pol), "dormant"); // 15 天
  A.equal(statusOf("2026-09-10", "2026-12-09", pol), "dormant"); // 90 天
  A.equal(statusOf("2026-09-09", "2026-12-09", pol), "archived"); // 91 天
  A.equal(statusOf(null, "2026-12-09", pol), "candidate");
  A.equal(statusOf("不是日期", "2026-12-09", pol), "candidate");
});

ok("进度行解析：日期+正文；坏行返回 null", () => {
  A.deepEqual(parseProgressLine("2026-12-07 产出《考试速查-DFS-BFS-DP.md》"), {
    date: "2026-12-07",
    text: "产出《考试速查-DFS-BFS-DP.md》",
  });
  A.equal(parseProgressLine("没有日期的一行"), null);
  A.equal(parseProgressLine(""), null);
});

ok("坏索引：units 不是数组 / 缺字段 → 不抛错，按长度走 life/general", () => {
  A.deepEqual(pickScene("随便说说看", "", { units: null }, SCENES), { scene: "life", unit: "" });
  A.deepEqual(pickScene("帮我想想这个问题的来龙去脉", "", null, SCENES), { scene: "general", unit: "" });
  const broken = { units: [{ slug: "x" }, null, { keywords: "不是数组" }] };
  A.doesNotThrow(() => pickScene("继续学 csp", "", broken, SCENES));
  A.deepEqual(pickScene('任意"引号\\反斜杠 这样的问句', "", null, SCENES).scene, "general");
});

// ---------------- 真产物自校验（D:\dsh-repo 不存在则跳过） ----------------
const UNITS_DIR = "D:\\dsh-repo\\units";
const SCAN_PS1 = "D:\\dsh-repo\\scripts\\units-scan.ps1";
const hasRepo = existsSync(`${UNITS_DIR}\\index.json`) && existsSync(SCAN_PS1);

if (!hasRepo) {
  console.log("  --  跳过真产物自校验（找不到 D:\\dsh-repo\\units 或 scripts\\units-scan.ps1）");
} else {
  const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
  const realIndex = readJson(`${UNITS_DIR}\\index.json`);
  const realScenes = readJson(`${UNITS_DIR}\\scenarios.json`);

  ok("真索引：≥3 条线，§4 必填字段齐全，card 文件真实存在", () => {
    A.ok(Array.isArray(realIndex.units));
    A.ok(realIndex.units.length >= 3);
    const required = ["slug", "kind", "title", "status", "card"];
    for (const u of realIndex.units) {
      for (const f of required) A.ok(f in u, `${u.slug} 缺 ${f}`);
      A.ok(["engineering", "study", "ops", "life"].includes(u.kind), `${u.slug} kind 非法`);
      if (u.status === "candidate") {
        // §9：候选线不注入，因此允许没有 keywords/stage/next/card
        A.equal(u.card ?? null, null, `${u.slug} 候选不该有卡`);
        A.ok(!u.current_stage, `${u.slug} 候选不该有阶段`);
        continue;
      }
      A.ok(Array.isArray(u.keywords) && u.keywords.length > 0, `${u.slug} keywords 空`);
      A.ok(u.current_stage && u.next_step, `${u.slug} 缺 stage/next（§4：缺一不可）`);
      A.ok(existsSync(`D:\\dsh-repo\\${String(u.card).replace(/\\/g, "/")}`), `${u.slug} 卡不存在：${u.card}`);
    }
    for (const slug of ["csp-2026", "dsh-memory", "dsh-repo"]) {
      A.ok(realIndex.units.some((u) => u.slug === slug), `缺真实线 ${slug}`);
    }
  });

  ok("真场景表：七套召回集与 §7.1 表格逐项一致（relMin/budget）", () => {
    const want = {
      engineering: [0.22, 500], study: [0.22, 500], ops: [0.22, 500],
      tooling: [0.22, 400], meta: [0.2, 500], life: [0.32, 200], general: [0.28, 350],
    };
    for (const [name, [relMin, budget]] of Object.entries(want)) {
      A.ok(realScenes.scenes[name], `缺场景 ${name}`);
      A.equal(realScenes.scenes[name].relMin, relMin, `${name}.relMin`);
      A.equal(realScenes.scenes[name].budget, budget, `${name}.budget`);
    }
    A.equal(realScenes.lifeMaxChars, 12);
    A.deepEqual(realScenes.lengthAdj, { lt8: -0.04, gte20: 0.04, clampMin: 0.15, clampMax: 0.4 });
    A.deepEqual(realScenes.order, ["engineering", "study", "ops", "tooling", "meta", "life", "general"]);
  });

  ok("真产物：索引里的线能被路由命中（cwd 与关键词两条路）", () => {
    const csp = realIndex.units.find((u) => u.slug === "csp-2026");
    A.ok(csp.cwd_prefixes.length > 0);
    A.deepEqual(pickScene("继续学点东西", csp.cwd_prefixes[0], realIndex, realScenes), {
      scene: "study", unit: "csp-2026",
    });
    A.deepEqual(pickScene("继续完善 memory 插件", "", realIndex, realScenes), {
      scene: "engineering", unit: "dsh-memory",
    });
    A.deepEqual(pickScene("今天好累", "", realIndex, realScenes), { scene: "life", unit: "" });
  });

  ok("真产物：扫描器剪枝名单与 test 的 PRUNED_EXACT 同口径", () => {
    const ps = readFileSync(SCAN_PS1, "utf8");
    for (const name of PRUNED_EXACT) {
      A.ok(ps.includes(`'${name}'`), `units-scan.ps1 缺剪枝项：${name}`);
    }
    A.ok(ps.includes("StartsWith('_')"), "缺 _ 前缀规则");
    A.ok(ps.includes("StartsWith('.')"), "缺点目录规则");
  });
}

console.log(`\n通过 ${pass} 项${process.exitCode ? "（有失败）" : ""}`);
