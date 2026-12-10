// 冒烟测试：不引任何依赖，用极简 React 替身把 client/index.js 的挂载函数渲染一遍。
// 覆盖：模块加载形状、三个槽位各 inject 一次、正常数据渲染不抛、401 时渲染树含 401 与 base。
import assert from "node:assert/strict";

let failures = 0;
const fail = (msg, err) => {
  failures += 1;
  console.error("FAIL:", msg, err ? `\n  ${err?.stack || err}` : "");
};

// ── 极简 React 替身 ────────────────────────────────────────────────────────
let current = null;
let pendingEffects = [];

const sameDeps = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

function createElement(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity) };
}

function useState(init) {
  const inst = current;
  const i = inst.idx++;
  if (!(i in inst.hooks)) {
    inst.hooks[i] = { value: typeof init === "function" ? init() : init };
  }
  const cell = inst.hooks[i];
  const set = (next) => {
    const value = typeof next === "function" ? next(cell.value) : next;
    if (!Object.is(value, cell.value)) {
      cell.value = value;
      inst.dirty = true;
    }
  };
  return [cell.value, set];
}

function useCallback(fn, deps) {
  const inst = current;
  const i = inst.idx++;
  const cell = inst.hooks[i];
  if (cell && sameDeps(cell.deps, deps)) return cell.fn;
  inst.hooks[i] = { fn, deps };
  return fn;
}

function useEffect(fn, deps) {
  const inst = current;
  const i = inst.idx++;
  const cell = inst.hooks[i];
  if (cell && sameDeps(cell.deps, deps)) return;
  inst.hooks[i] = { deps };
  pendingEffects.push({ inst, fn });
}

const miniReact = { createElement, useState, useEffect, useCallback, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), Fragment: "fragment" };

// 渲染树：函数组件挂到按路径定位的实例上，钩子状态跨轮存活。
const instances = new Map();

function getInst(path) {
  let inst = instances.get(path);
  if (!inst) {
    inst = { hooks: [], idx: 0, dirty: false };
    instances.set(path, inst);
  }
  return inst;
}

function instantiate(node, path) {
  if (node === null || node === undefined || node === false || node === true) return null;
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child, i) => instantiate(child, `${path}.${i}`));
  if (typeof node !== "object" || !node.type) return null;

  const { type, props, children } = node;
  if (typeof type === "function") {
    const inst = getInst(path);
    inst.idx = 0;
    const passed = { ...(props || {}) };
    if (children.length === 1) passed.children = children[0];
    else if (children.length > 1) passed.children = children;
    const prev = current;
    current = inst;
    let out;
    try {
      out = type(passed);
    } finally {
      current = prev;
    }
    return instantiate(out, `${path}/out`);
  }
  return { tag: type, props, children: instantiate(children, `${path}/c`) };
}

const sleep = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 有界重渲染：最多 8 轮，直到没有组件再标脏。effect 的异步拒绝必须冒泡，不能被吞掉。 */
async function settle(Component, props = {}) {
  let tree = null;
  for (let round = 0; round < 8; round += 1) {
    for (const inst of instances.values()) inst.dirty = false;
    pendingEffects = [];
    tree = instantiate(createElement(Component, props), "$root");
    const promises = [];
    const rejected = [];
    for (const { fn } of pendingEffects) {
      const out = fn();
      if (out && typeof out.then === "function") promises.push(out.catch((err) => rejected.push(err)));
    }
    await Promise.all(promises);
    await sleep();
    await sleep();
    if (rejected.length) throw rejected[0];
    if (![...instances.values()].some((inst) => inst.dirty)) break;
  }
  return tree;
}

/** 先渲染；opts.interact(tree, rerender) 可在树上触发交互后再渲染一轮（组件状态保留）。 */
async function renderRoot(Component, props = {}, opts = {}) {
  instances.clear();
  let tree = await settle(Component, props);
  if (typeof opts.interact === "function") {
    const rerender = () => settle(Component, props);
    await opts.interact(tree, rerender);
    tree = await rerender();
  }
  return tree;
}

function texts(node, acc = []) {
  if (node === null || node === undefined) return acc;
  if (typeof node === "string" || typeof node === "number") {
    acc.push(String(node));
    return acc;
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, acc);
    return acc;
  }
  if (typeof node === "object" && node.tag) {
    const p = node.props || {};
    for (const key of ["title", "placeholder", "aria-label"]) if (typeof p[key] === "string") acc.push(p[key]);
    texts(node.children, acc);
  }
  return acc;
}
const flatText = (tree) => texts(tree).join(" ");

/** 收集渲染树里的 host <button>，用于模拟点击。 */
function buttons(node, acc = []) {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) buttons(child, acc);
    return acc;
  }
  if (node.tag === "button") acc.push(node);
  if (node.children) buttons(node.children, acc);
  return acc;
}
const buttonText = (b) => flatText(b.children || []).trim();

/** 收集渲染树里的 host <input>（维护页归档勾选 / 配置页开关）。 */
function inputs(node, acc = []) {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) inputs(child, acc);
    return acc;
  }
  if (node.tag === "input") acc.push(node);
  if (node.children) inputs(node.children, acc);
  return acc;
}

// ── 假 fetch ───────────────────────────────────────────────────────────────
const BASE0 = "/api/dsh-memory";
// 待审队列夹具：默认空，⑤ 号用例往里塞数据
const PENDING = [];
const STATS = {
  root: "D:\\memory",
  gate: "assist",
  embedder: { ready: true, dim: 1024 },
  counts: { active: 7, staged: 0, archived: 0, deleted: 0, superseded: 0, total: 7, vectors: 5, links: 2, pending: 0, trash: 0 },
  budget: {},
  llm: { enabled: false },
  subjects: [{ subject: "user", count: 4 }, { subject: "dsh", count: 3 }],
  modes: { fact: 5, decision: 2 },
};
const DIAG = {
  ok: true,
  version: "0.3.0",
  apiPrefix: BASE0,
  mount: { mounted: true, prefix: BASE0, routes: 31, failures: [], at: "2026-11-11T06:10:00.000Z", reason: "已挂载 31 条路由" },
  counts: { active: 7, staged: 0, archive: 0, errors: 0, edges: 2 },
  channels: { fts: true, vec: true },
  subjects: [{ subject: "user", count: 4 }],
  logTail: ["[memory] ready"],
  client: { declared: true, slots: ["settings.section", "sidebar.pannellist"] },
};

let mode401 = false;
const posts = [];
const fakeFetch = async (url, init = {}) => {
  const path = String(url);
  const method = String(init?.method || "GET").toUpperCase();
  if (method === "POST") {
    let body = null;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null;
    } catch {
      body = String(init?.body);
    }
    posts.push({ path, body });
  }
  if (mode401) return { ok: false, status: 401, json: async () => ({ ok: false, message: "unauthorized" }) };
  if (path.includes("/restore-archived") && method === "POST") {
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { ok: true, restored: (posts.at(-1)?.body?.ids || []).length } }) };
  }
  if (path.endsWith("/diag")) return { ok: true, status: 200, json: async () => ({ ok: true, data: DIAG }) };
  if (path.endsWith("/stats")) return { ok: true, status: 200, json: async () => ({ ok: true, data: STATS }) };
  if (path.endsWith("/browse")) return { ok: true, status: 200, json: async () => ({ ok: true, data: { mode: "facts", total: 1, rows: [{ id: "abcdef12345", subject: "user", predicate: "likes", value: "鱼", pinned: 0, short_id: "#12345" }] } }) };
  if (path.endsWith("/pending")) return { ok: true, status: 200, json: async () => ({ ok: true, data: PENDING }) };
  // 2026-12-09（面板接线）：新路由夹具
  if (path.includes("/units")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          scenes: { engineering: { relMin: 0.22, budget: 500 }, study: { relMin: 0.22, budget: 500 }, general: { relMin: 0.28, budget: 350 } },
          units: [
            { slug: "csp-2026", kind: "study", status: "active", current_stage: "DFS 已讲", next_step: "BFS 讲完", last_progress_at: "2026-12-07" },
          ],
          sample: { query: "继续学 CSP", scene: "study", unit: "csp-2026" },
        },
      }),
    };
  }
  if (path.includes("/sleep")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: { ok: true, lastOk: 1765000000000, catchUpHours: 20, jobs: [{ id: "sleep:2026-12-08:maintain", key: "2026-12-08:maintain", status: "ok", attempts: 1, updated_at: 1765000000000 }] },
      }),
    };
  }
  if (path.includes("/archived")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: { ok: true, total: 2, items: [{ id: "arch_1", value: "归档事实一", subject: "user", predicate: "prefers", created_at: "2026-12-01" }, { id: "arch_2", value: "归档事实二", subject: "dsh", predicate: "uses", created_at: "2026-12-02" }] },
      }),
    };
  }
  if (path.endsWith("/config")) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: {
          config: { root: "D:\\memory", extractor: { enabled: true, apiKey: "sk-…abcd" }, units: { enabled: true }, extract: { gate: "on" }, inject: { maxChars: 900 } },
          schema: [
            { group: "基础", key: "root", type: "dir", label: "记忆库路径" },
            { group: "抽取", key: "extractor.apiKey", type: "secret", label: "API Key" },
            { group: "抽取", key: "extractor.enabled", type: "bool", label: "启用抽取" },
            { group: "新能力", key: "units.enabled", type: "bool", label: "场景/线模型" },
            { group: "新能力", key: "extract.gate", type: "boolStr", label: "写入硬闸" },
          ],
          skipped: ["extractor.apiKey"],
          restartRequired: false,
        },
      }),
    };
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, message: "not found" }) };
};
globalThis.fetch = fakeFetch;

// ── 加载模块 ───────────────────────────────────────────────────────────────
function installWindow() {
  const holder = { confirm: () => true, location: { origin: "http://127.0.0.1:1" } };
  let captured = null;
  holder.__ModuleLoader__ = { load(def) { captured = def; } };
  globalThis.window = holder;
  return () => captured;
}

async function loadClient(tag) {
  const getDef = installWindow();
  const mod = await import(`../client/index.js?case=${tag}`);
  assert.ok(mod, "client/index.js 没有导出");
  const def = getDef();
  assert.ok(def, "client/index.js 没有调用 window.__ModuleLoader__.load");
  assert.equal(def.id, "@jinshuxuan/dsh-memory", "loader id 不对");
  return def;
}

function mountNames(def) {
  const require = (name) => {
    if (name === "react") return miniReact;
    throw new Error(`未知模块 ${name}`);
  };
  const exportsObj = def.factory(require);
  const regs = [];
  const ctx = {
    slots: {
      inject(name, fn) {
        regs.push({ name, fn });
        return () => {};
      },
      register(spec, Comp) {
        return Comp;
      },
    },
    locale: { register() {} },
    effect(fn) {
      fn();
    },
  };
  exportsObj.apply(ctx);
  return { exportsObj, regs };
}

const slotNames = (regs) => regs.map((r) => r.name);

async function main() {
  // ① 加载形状
  const def = await loadClient("ok");
  const { exportsObj, regs } = mountNames(def);
  assert.deepEqual(exportsObj.inject, ["slots", "locale"], "inject 数组应为 [slots, locale]");
  assert.deepEqual(slotNames(regs), ["settings.section", "sidebar.pannellist", "main"], "三个槽位应各注册一次");
  assert.equal(regs.length, 3, "槽位注册数应为 3");

  // ② 正常数据渲染：设置页 + 侧边栏，各自拿到组件并渲染，不应抛错
  const settingsComp = regs[0].fn();
  assert.equal(typeof settingsComp, "function", "settings.section 挂载函数应返回组件");
  const settingsTree = await renderRoot(settingsComp, {});
  const settingsText = flatText(settingsTree);
  assert.ok(settingsText.includes("记忆库"), "设置页标题缺失");
  assert.ok(settingsText.includes("活跃 7"), `状态条应显示活跃 7，实际：${settingsText.slice(0, 300)}`);
  assert.ok(settingsText.includes("v0.3.0"), "状态条应显示包版本");
  assert.ok(settingsText.includes("user"), "概览应显示主语分布");
  assert.ok(settingsText.includes("事实"), "概览应显示类型分布");
  // 2026-12-09（面板接线）：概览新增场景/线示例判定 + 注入预算
  assert.ok(settingsText.includes("场景/线（示例判定）"), `概览缺少场景/线卡片，实际：${settingsText.slice(0, 500)}`);
  assert.ok(settingsText.includes("继续学 CSP") && settingsText.includes("study"), "概览应显示示例判定 study");
  assert.ok(settingsText.includes("csp-2026"), "概览应显示命中的线");
  assert.ok(settingsText.includes("注入预算 ≤900"), `概览应显示注入预算 900，实际：${settingsText.slice(0, 500)}`);

  const sideComp = regs[1].fn();
  const sideTree = await renderRoot(sideComp, { size: 18, active: false });
  const sideText = flatText(sideTree);
  assert.ok(sideText.includes("记忆库"), "侧边栏 title 应提示记忆库");
  assert.ok(sideText.includes("活跃 7") && sideText.includes("待审 0"), `侧边栏 badge 应显示活跃 7 / 待审 0，实际：${sideText}`);

  const mainComp = regs[2].fn();
  await renderRoot(mainComp, {});
  assert.equal(typeof mainComp, "function", "main 槽位应挂完整面板");

  // ④ 配置页：切到「配置」→ 点保存，掩码占位符不得被回传覆盖真 key
  posts.length = 0;
  await renderRoot(settingsComp, {}, {
    interact: async (tree, rerender) => {
      const tabBtn = buttons(tree).find((b) => buttonText(b) === "配置");
      assert.ok(tabBtn, "找不到「配置」页签按钮");
      tabBtn.props.onClick?.();
      const cfgTree = await rerender();
      assert.ok(flatText(cfgTree).includes("API Key"), "配置页应渲染密钥字段");
      assert.ok(flatText(cfgTree).includes("场景/线模型"), "配置页应渲染 units.enabled 开关行");
      assert.ok(flatText(cfgTree).includes("写入硬闸"), "配置页应渲染 extract.gate 开关行");
      const saveBtn = buttons(cfgTree).find((b) => buttonText(b) === "保存");
      assert.ok(saveBtn, "配置页缺少保存按钮");
      saveBtn.props.onClick?.();
      await sleep();
      await sleep();
    },
  });
  const cfgPost = posts.filter((p) => p.path.endsWith("/config")).at(-1);
  assert.ok(cfgPost, "保存配置时没有发出 POST /config");
  const bodyRaw = JSON.stringify(cfgPost.body ?? null);
  assert.ok(!bodyRaw.includes("…") && !bodyRaw.includes("***"), `POST /config 回传了掩码占位符：${bodyRaw}`);
  assert.equal(cfgPost.body?.extractor?.apiKey, undefined, "掩码 apiKey 不应写回");
  assert.equal(cfgPost.body?.root, "D:\\memory", "非密钥字段应正常回传");
  assert.equal(cfgPost.body?.units?.enabled, true, "units.enabled 应作为布尔开关回传");
  assert.equal(cfgPost.body?.extract?.gate, "on", "extract.gate 应以字符串 on/off 回传");

  // ⑤ 审批：目标是助手事实的重放疑点折叠成计数，展开后才出现正文；疑点始终只能驳回
  PENDING.push(
    {
      id: "pr_conflict_1",
      memory_id: "m_target_user",
      reason: "conflict",
      created_at: Date.now(),
      target_subject: "user",
      candidate: { value: "普通冲突正文", subject: "user", predicate: "prefers" },
    },
    {
      id: "pr_susp_a1",
      memory_id: "m_target_a1",
      reason: "replay_suspicion",
      created_at: Date.now(),
      target_subject: "assistant",
      candidate: { value: "重放疑点：甲", subject: "user", predicate: "replay_suspicion" },
    },
    {
      id: "pr_susp_a2",
      memory_id: "m_target_a2",
      reason: "replay_suspicion",
      created_at: Date.now(),
      target_subject: "assistant",
      candidate: { value: "重放疑点：乙", subject: "user", predicate: "replay_suspicion" },
    },
  );
  await renderRoot(settingsComp, {}, {
    interact: async (tree, rerender) => {
      const reviewTab = buttons(tree).find((b) => buttonText(b) === "审批");
      assert.ok(reviewTab, "找不到「审批」页签按钮");
      reviewTab.props.onClick?.();
      const reviewTree = await rerender();
      const collapsed = flatText(reviewTree);
      assert.ok(collapsed.includes("普通冲突正文"), `非疑点冲突应平铺，实际：${collapsed.slice(0, 400)}`);
      assert.ok(collapsed.includes("助手侧疑点 · 2 条"), `应折叠 2 条助手侧疑点，实际：${collapsed.slice(0, 400)}`);
      assert.ok(!collapsed.includes("重放疑点：甲"), "折叠态不应渲染疑点正文");
      assert.equal(
        buttons(reviewTree).filter((b) => buttonText(b) === "通过").length,
        1,
        "疑点不可通过：只有普通冲突行该有「通过」按钮",
      );
      const expandBtn = buttons(reviewTree).find((b) => buttonText(b) === "展开");
      assert.ok(expandBtn, "折叠行缺少「展开」按钮");
      expandBtn.props.onClick?.();
      const expanded = flatText(await rerender());
      assert.ok(expanded.includes("重放疑点：甲") && expanded.includes("重放疑点：乙"), `展开后应出现两条疑点，实际：${expanded.slice(0, 500)}`);
      assert.equal(
        buttons(await rerender()).filter((b) => buttonText(b) === "通过").length,
        1,
        "展开后疑点仍不可通过",
      );
    },
  });

  // ⑥ 维护页：场景与线 / 睡眠 / 归档管理 三卡 + 勾选恢复
  posts.length = 0;
  await renderRoot(settingsComp, {}, {
    interact: async (tree, rerender) => {
      const maintTab = buttons(tree).find((b) => buttonText(b) === "维护");
      assert.ok(maintTab, "找不到「维护」页签按钮");
      maintTab.props.onClick?.();
      const maintTree = await rerender();
      const maintText = flatText(maintTree);
      assert.ok(maintText.includes("场景与线"), `维护页缺少场景与线卡片，实际：${maintText.slice(0, 500)}`);
      assert.ok(maintText.includes("继续学 CSP") && maintText.includes("study / csp-2026"), `缺少示例判定，实际：${maintText.slice(0, 500)}`);
      assert.ok(maintText.includes("BFS 讲完"), "活跃线应显示下一步");
      assert.ok(maintText.includes("睡眠") && maintText.includes("20 小时"), "睡眠卡片应显示补跑小时");
      assert.ok(maintText.includes("上次成功"), "睡眠卡片应显示上次成功时间");
      assert.ok(maintText.includes("归档管理") && maintText.includes("共 2 条"), "归档卡片应显示总数");
      assert.ok(maintText.includes("归档事实一"), "归档卡片应列出事实");
      const boxes = inputs(maintTree).filter((i) => i.props?.type === "checkbox");
      assert.equal(boxes.length, 2, `两条归档应各有一个勾选框，实际 ${boxes.length}`);
      boxes[0].props.onChange?.({ target: { checked: true } });
      const checkedTree = await rerender();
      const restoreBtn = buttons(checkedTree).find((b) => buttonText(b).startsWith("恢复选中"));
      assert.ok(restoreBtn, "缺少「恢复选中」按钮");
      restoreBtn.props.onClick?.();
      await sleep();
      await sleep();
      const restorePost = posts.filter((p) => p.path.endsWith("/restore-archived")).at(-1);
      assert.ok(restorePost, "恢复时没有 POST /restore-archived");
      assert.deepEqual(restorePost.body?.ids, ["arch_1"], `恢复 ids 不对：${JSON.stringify(restorePost.body)}`);
      assert.ok(flatText(await rerender()).includes("已恢复 1 条"), "恢复成功后应显示结果文案");
    },
  });

  // ③ 401：换一个 ESM 实例（模块内探测缓存不共享），全 401 时必须渲染出 401 与 base
  mode401 = true;
  const def401 = await loadClient("unauthorized");
  const mount401 = mountNames(def401);
  assert.deepEqual(slotNames(mount401.regs), ["settings.section", "sidebar.pannellist", "main"], "401 场景槽位注册不一致");
  const errorComp = mount401.regs[0].fn();
  const errorTree = await renderRoot(errorComp, {});
  const errorText = flatText(errorTree);
  assert.ok(errorText.includes("401"), `401 场景渲染树应含 401，实际：${errorText.slice(0, 300)}`);
  assert.ok(errorText.includes(BASE0), "401 场景应显示实际 base");
  assert.ok(errorText.includes("重试"), "401 场景应提供重试按钮");

  console.log("PASS client smoke: 3 slots, inject deep-equal, render ok, scene line ok, config mask-safe + new switches, maintenance 3 cards + restore, review fold ok, 401 banner ok");
}

try {
  await main();
} catch (err) {
  fail("冒烟测试中断", err);
}
if (failures > 0) {
  console.error(`FAILED: ${failures} 项`);
  process.exit(1);
}
console.log("PASS");