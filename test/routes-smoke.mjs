// 宿主路由层冒烟：验证 src/service.js 用 ctx.webServer.register({kind:"exact",path,handler})
// 挂出 /api/dsh-memory/*，且 handler 是 Node 风格的 (req,res)。
// 这套断言就是 2026-11-11 那次「UI 全 404」的回归防线。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { attachService, __internal } from "../src/service.js";

const routes = new Map();
const webServer = {
  register(route) {
    if (!route || typeof route.path !== "string" || typeof route.handler !== "function") {
      throw new Error("route 形状不对：需要 {kind:'exact',path,handler}");
    }
    if (route.kind !== "exact") throw new Error("只支持 kind:'exact'");
    if (!route.path.startsWith("/")) throw new Error("path 必须以 / 开头");
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};

const ctx = {
  get: (name) => (name === "webServer" ? webServer : undefined),
  inject: () => {},
};
const savedPatches = [];
const api = {
  root: process.cwd(),
  log: () => {},
  loadConfig: () => ({ lane: "test" }),
  maskKey: (k) => "sk-…" + String(k).slice(-4),
  saveConfig: (patch) => {
    savedPatches.push(patch);
    return JSON.parse(JSON.stringify(patch));
  },
};
const store = null; // 需要 store 的接口会在 handler 里抛错 → 断言 500 信封，不静默

attachService(ctx, store, api);

// ── 1. 注册了什么 ─────────────────────────────────────────────────────────
const PREFIX = "/api/dsh-memory";
for (const path of ["/ui", "/stats", "/overview", "/list", "/pending", "/approve", "/reject", "/delete", "/restore", "/maintenance", "/config", "/diag", "/browse", "/pin", "/open", "/open-env", "/export", "/units", "/sleep", "/archived", "/restore-archived"]) {
  assert.ok(routes.has(PREFIX + path), `缺少路由 ${PREFIX}${path}`);
}
// 客户端实际会 fetch 的路径必须在服务端存在（两侧契约对齐）
for (const path of ["/stats", "/overview", "/list", "/pending", "/browse", "/pin", "/config", "/dialog/dir", "/dialog/export", "/export", "/maintenance", "/open-env", "/update", "/fact", "/ledger", "/ledger-update", "/normalize", "/probe", "/skill", "/audit", "/units", "/sleep", "/archived", "/restore-archived"]) {
  assert.ok(routes.has(PREFIX + path), `客户端调用的 ${path} 服务端未注册`);
}
assert.ok(![...routes.keys()].some((p) => p.startsWith("/api/jinshuxuan")), "不应再注册旧的 scope 前缀");
assert.ok(![...routes.keys()].some((p) => p.startsWith("/memory-api")), "不应再注册 /memory-api");

// ── 2. handler：假 req/res ────────────────────────────────────────────────
function fakeReq(method, body, headers = undefined) {
  const listeners = {};
  const req = {
    method,
    headers,
    on(evt, fn) {
      (listeners[evt] ||= []).push(fn);
      return req;
    },
    destroy() {},
  };
  setImmediate(() => {
    if (body !== undefined) (listeners.data || []).forEach((fn) => fn(Buffer.from(body)));
    (listeners.end || []).forEach((fn) => fn());
  });
  return req;
}
function fakeRes() {
  const out = {};
  return {
    status: 0,
    headers: null,
    body: "",
    writeHead(status, headers) {
      out.status = status;
      out.headers = headers;
      this.status = status;
      this.headers = headers;
    },
    end(chunk) {
      this.body = String(chunk ?? "");
    },
    get json() {
      return JSON.parse(this.body);
    },
  };
}

const uiRes = fakeRes();
await routes.get(PREFIX + "/ui").handler(fakeReq("GET"), uiRes);
assert.equal(uiRes.status, 200);
assert.match(uiRes.headers["content-type"], /text\/html/);
assert.match(uiRes.body, /<html/i, "UI 页面没吐 HTML");
// 独立页里的前端 API 前缀必须和宿主挂载前缀一致（曾因两者漂移导致页面全 401）
assert.match(uiRes.body, /API_BASES = \["\/api\/dsh-memory"\]/, "ui.html 的 API_BASES 与挂载前缀不一致");
assert.ok(!uiRes.body.includes("/api/jinshuxuan/dsh-memory"), "ui.html 仍残留旧的 scope 前缀");

// GET /config 走 api.loadConfig，不需要 store → 必须 200 + {ok:true,data}
const cfgRes = fakeRes();
await routes.get(PREFIX + "/config").handler(fakeReq("GET"), cfgRes);
assert.equal(cfgRes.status, 200, "GET /config 应为 200");
assert.equal(cfgRes.json.ok, true, "GET /config 应返回 ok:true 信封");
assert.equal(typeof cfgRes.json.data, "object", "GET /config data 应为配置对象");

// 方法不匹配 → 405（/diag 只挂 GET）
const badRes = fakeRes();
await routes.get(PREFIX + "/diag").handler(fakeReq("POST", "{}"), badRes);
assert.equal(badRes.status, 405);

// POST 体解析：坏 JSON → 500 且信封 ok:false
const badJson = fakeRes();
await routes.get(PREFIX + "/browse").handler(fakeReq("POST", "{not json"), badJson);
assert.equal(badJson.status, 500);
assert.equal(badJson.json.ok, false);
assert.match(badJson.json.message, /invalid JSON body/);

// 需要 store 的接口在缺 store 时兜成 500 信封，不能挂死或吐非 JSON
const diagRes = fakeRes();
await routes.get(PREFIX + "/diag").handler(fakeReq("GET"), diagRes);
assert.equal(diagRes.status, 500);
assert.equal(diagRes.json.ok, false);
assert.match(diagRes.headers["content-type"], /application\/json/);

// 跨站 Origin → 403；同源 Origin 放行（之后因缺 store 兜 500）
const evilRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { origin: "http://evil.example", host: "127.0.0.1:1234" }), evilRes);
assert.equal(evilRes.status, 403, "跨站 Origin 应 403");
assert.equal(evilRes.json.code, "BAD_ORIGIN");

const sameRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { origin: "http://127.0.0.1:1234", host: "127.0.0.1:1234" }), sameRes);
assert.notEqual(sameRes.status, 403, "同源 Origin 不应被挡");

// 跨端口同 hostname（面板 5173 → API 1234）也应放行
const crossPortRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { origin: "http://127.0.0.1:5173", host: "127.0.0.1:1234" }), crossPortRes);
assert.notEqual(crossPortRes.status, 403, "跨端口同 host 不应被挡");

// 2026-11-19（面板可填 Key）：raw key 允许写盘（明文存 config.json，0600），回传必须掩码
const rawKeyRes = fakeRes();
await routes.get(PREFIX + "/config").handler(fakeReq("POST", JSON.stringify({ extractor: { apiKey: "sk-raw-123456" } })), rawKeyRes);
assert.equal(rawKeyRes.status, 200);
assert.equal(rawKeyRes.json.ok, true, "raw key 应允许写盘");
assert.equal(savedPatches.at(-1).extractor.apiKey, "sk-raw-123456", "Key 应进入保存补丁");
assert.equal(rawKeyRes.json.data.plaintextKeyWritten, true);
assert.ok(!String(rawKeyRes.json.data.config.extractor.apiKey).includes("sk-raw-123456"), "回传不允许出现明文");

// 可选 token：设了 env 后，无 Origin 的本地调用必须带 header；同源面板不受影响
process.env.DSH_MEMORY_API_TOKEN = "test-token";
const noTokRes = fakeRes();
await routes.get(PREFIX + "/browse").handler(fakeReq("POST", "{}"), noTokRes);
assert.equal(noTokRes.status, 401, "无 token 应 401");
assert.equal(noTokRes.json.code, "BAD_TOKEN");

const tokRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { "x-dsh-memory-token": "test-token" }), tokRes);
assert.notEqual(tokRes.status, 401, "带 token 不应 401");

const tokOriginRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { origin: "http://127.0.0.1:1234", host: "127.0.0.1:1234" }), tokOriginRes);
assert.notEqual(tokOriginRes.status, 401, "同源面板不应被 token 挡");

const panelRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { "x-dsh-memory-panel": "1" }), panelRes);
assert.notEqual(panelRes.status, 401, "面板标识不应被 token 挡");

const siteRes = fakeRes();
await routes
  .get(PREFIX + "/browse")
  .handler(fakeReq("POST", "{}", { "sec-fetch-site": "same-origin" }), siteRes);
assert.notEqual(siteRes.status, 401, "浏览器同源请求不应被 token 挡");
delete process.env.DSH_MEMORY_API_TOKEN;

// ── 3. 2026-12-09（面板接线）：/units /sleep /archived /restore-archived ─────
const unitsRes = fakeRes();
await routes.get(PREFIX + "/units").handler(fakeReq("GET"), unitsRes);
assert.equal(unitsRes.status, 200, "GET /units 应为 200");
assert.ok(Array.isArray(unitsRes.json.data.units), "/units units 应为数组");
assert.equal(unitsRes.json.data.sample.query, "继续学 CSP");

const unitsDir = mkdtempSync(join(tmpdir(), "dshmem-units-"));
try {
  writeFileSync(
    join(unitsDir, "index.json"),
    JSON.stringify({ units: [{ slug: "csp-2026", kind: "study", status: "active", keywords: ["csp"], current_stage: "DFS", next_step: "BFS", last_progress_at: "2026-12-07" }] }),
  );
  writeFileSync(join(unitsDir, "scenarios.json"), JSON.stringify({ scenes: { study: { relMin: 0.22, budget: 500 } } }));
  const u = __internal.unitsOf({ units: { indexDir: unitsDir } });
  assert.equal(u.ok, true);
  assert.equal(u.sample.scene, "study");
  assert.equal(u.sample.unit, "csp-2026");
  assert.equal(u.units[0].next_step, "BFS");
  assert.ok(u.scenes.study, "应读到场景表");
  // 读不到目录：空表 + reason，不抛错
  const missing = __internal.unitsOf({ units: { indexDir: join(unitsDir, "__nope__") } });
  assert.deepEqual(missing.units, [], "读不到时 units 应为空");
  assert.match(String(missing.reason), /读不到/);
} finally {
  rmSync(unitsDir, { recursive: true, force: true });
}

// 缺 store：/sleep /archived 返回 ok:false + reason（200 信封，不抛）
const sleepRes = fakeRes();
await routes.get(PREFIX + "/sleep").handler(fakeReq("GET"), sleepRes);
assert.equal(sleepRes.status, 200, "GET /sleep 应为 200");
assert.equal(sleepRes.json.data.ok, false, "缺 store 时 /sleep 应 ok:false");
assert.equal(typeof sleepRes.json.data.reason, "string");

const archivedRes = fakeRes();
await routes.get(PREFIX + "/archived").handler(fakeReq("GET"), archivedRes);
assert.equal(archivedRes.status, 200, "GET /archived 应为 200");
assert.equal(archivedRes.json.data.ok, false, "缺 store 时 /archived 应 ok:false");

// 批量恢复：只收数组、每批 ≤50
for (const [body, code] of [
  [{ ids: "x" }, "BAD_ARGS"],
  [{ ids: Array.from({ length: 51 }, (_, i) => `id${i}`) }, "TOO_MANY"],
]) {
  const bad = fakeRes();
  await routes.get(PREFIX + "/restore-archived").handler(fakeReq("POST", JSON.stringify(body)), bad);
  assert.equal(bad.json.data.ok, false);
  assert.equal(bad.json.data.code, code);
}

// 真库：archived 列表 / 批量恢复 / panel_audit / 睡眠 jobs
const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE memory (id TEXT PRIMARY KEY, status TEXT, value TEXT, subject TEXT, predicate TEXT, created_at TEXT, deleted_at TEXT);
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT, key TEXT, status TEXT, attempts INTEGER, updated_at INTEGER, last_error TEXT);
`);
db.prepare("INSERT INTO memory VALUES (?,?,?,?,?,?,?)").run("m_arch1", "archived", "归档一", "user", "prefers", "2026-12-01", null);
db.prepare("INSERT INTO memory VALUES (?,?,?,?,?,?,?)").run("m_arch2", "archived", "归档二", "dsh", "uses", "2026-12-02", null);
db.prepare("INSERT INTO memory VALUES (?,?,?,?,?,?,?)").run("m_active", "active", "活跃", "user", "likes", "2026-12-03", null);
const store2 = { db };
const archList = __internal.archivedOf(store2, { limit: 50 });
assert.equal(archList.ok, true);
assert.equal(archList.total, 2, "archived 总数应为 2");
const rr = __internal.restoreArchivedOf(store2, ["m_arch1"]);
assert.equal(rr.ok, true);
assert.equal(rr.restored, 1);
assert.equal(db.prepare("SELECT status FROM memory WHERE id='m_arch1'").get().status, "active");
const auditRow = db.prepare("SELECT action, via FROM panel_audit ORDER BY id DESC LIMIT 1").get();
assert.equal(auditRow.action, "restore-archived");
assert.equal(auditRow.via, "panel", "恢复必须写 panel_audit via='panel'");
assert.equal(__internal.archivedOf(store2, {}).total, 1);

db.prepare("INSERT INTO meta VALUES ('sleep:last_ok','1765000000000')").run();
for (let i = 0; i < 11; i += 1) {
  db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)").run(`sleep:j${i}`, "sleep", `2026-12-0${(i % 9) + 1}:job${i}`, "ok", 1, 1765000000000 + i, null);
}
db.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)").run("other:1", "other", "k", "ok", 1, 1765000000000, null);
const sl = __internal.sleepOf(store2, { sleep: { catchUpHours: 20 } });
assert.equal(sl.ok, true);
assert.equal(sl.lastOk, 1765000000000);
assert.equal(sl.catchUpHours, 20);
assert.equal(sl.jobs.length, 10, "睡眠作业只取最近 10 条");
db.close();

console.log(`PASS routes smoke: ${routes.size} routes on ${PREFIX}, ${PREFIX}/ui 吐 HTML, 405 / 坏 JSON 500 / 缺 store 兜底 / 跨站 403 / 跨站 token / 面板 Key 可写且回传掩码 / units·sleep·archived·restore 新路由`);