// /overview 回归：数据源页的数据必须分类正确（事实/片段/归纳/待审/错误台账/skill）。
// 运行：node test/overview.mjs
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { attachService } from "../src/service.js";

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE memory (id INTEGER PRIMARY KEY, subject TEXT, predicate TEXT, status TEXT, mtype TEXT, deleted_at TEXT);
  CREATE TABLE episode (id INTEGER PRIMARY KEY);
  CREATE TABLE memory_vec (id INTEGER PRIMARY KEY);
  CREATE TABLE memory_link (src TEXT, dst TEXT);
  CREATE TABLE pending_review (id INTEGER PRIMARY KEY, resolution TEXT);
  CREATE TABLE error_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, cmd TEXT, symptom TEXT, root_cause TEXT, lesson TEXT, hits INTEGER, status TEXT);
`);

const fact = db.prepare("INSERT INTO memory (subject, predicate, status, mtype, deleted_at) VALUES (?, ?, ?, ?, NULL)");
fact.run("user", "prefers", "active", "fact");
fact.run("user", "requires", "active", "decision");
fact.run("dsh", "layout", "staged", "fact");
fact.run("user", "abstract", "active", "fact");
db.exec("UPDATE memory SET predicate = 'abstract' WHERE id = 4");
db.prepare("INSERT INTO episode (id) VALUES (1),(2),(3)").run();
db.prepare("INSERT INTO memory_vec (id) VALUES (1),(2)").run();
db.prepare("INSERT INTO memory_link (src, dst) VALUES ('a','b'),('b','c'),('c','d')").run();
db.prepare("INSERT INTO pending_review (resolution) VALUES (NULL)").run();

const err = db.prepare("INSERT INTO error_ledger (cmd, symptom, root_cause, lesson, hits, status) VALUES (?, ?, ?, ?, ?, ?)");
err.run("cua click", "", "没激活窗口", "先截图确认", 7, "active");
err.run("pwsh cd", "路径不存在", "没先验证", "先 Test-Path", 2, "active");
err.run("web_fetch", "timeout", "", "", 3, "undiagnosed");
err.run("terminal_open", "not found", "", "", 1, "undiagnosed");
err.run("old", "x", "y", "z", 9, "deleted");

const routes = new Map();
const webServer = {
  register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};
const ctx = { get: (name) => (name === "webServer" ? webServer : undefined), inject: () => {} };
const api = { root: process.cwd(), log: () => {}, loadConfig: () => ({ gate: "assist" }) };
attachService(ctx, { db }, api);

function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: "",
    writeHead(status, headers) {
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
const req = { method: "GET", headers: {}, on() {}, destroy() {} };

const res = fakeRes();
await routes.get("/api/dsh-memory/overview").handler(req, res);
assert.equal(res.status, 200, `GET /overview 应为 200，实际 ${res.status}: ${res.body.slice(0, 200)}`);
assert.equal(res.json.ok, true);
const d = res.json.data;

const byKey = Object.fromEntries(d.sources.map((s) => [s.key, s.count]));
assert.equal(byKey.facts, 4, "事实应含 4 条未删除");
assert.equal(byKey.active, 3, "活跃应含 3 条");
assert.equal(byKey.staged, 1, "待审应为 1 条（predicate=abstract 那条不是 staged）");
assert.equal(byKey.episodes, 3);
assert.equal(byKey.abstracts, 1);
assert.equal(byKey.vectors, 2);
assert.equal(byKey.links, 3);
assert.equal(d.errors.total, 4, "软删行不计入");
assert.equal(d.errors.diagnosed, 2);
assert.equal(d.errors.undiagnosed, 2);
assert.equal(d.errors.top[0].hits, 7, "按 hits 降序");
assert.equal(d.errors.top[0].what, "cua click");
assert.equal(d.errors.top[0].undiagnosed, false);
assert.equal(d.errors.top[1].undiagnosed, true, "无根因无教训的行标未诊断");
assert.ok(Array.isArray(d.subjects) && d.subjects.length >= 2, "主语分布不应为空");
assert.equal(d.modes.decision, 1, "类型分布应含 decision");
assert.ok(Array.isArray(d.skills.items), "skill 列表字段必须存在（无草稿时为空数组）");

console.log(`PASS overview: sources=${d.sources.length} errors=${d.errors.total} undiag=${d.errors.undiagnosed} top=${d.errors.top[0].hits}`);
