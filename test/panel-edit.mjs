// 面板写入口回归：/update /ledger /ledger-update /normalize /probe /skill /audit
// 真开一个 MemoryStore（空库、不下载模型），不碰本机 ~/.dsh-memory。
// 运行：node test/panel-edit.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "dshmem-panel-"));
process.env.DSH_MEMORY_ROOT = dir;
process.env.DSH_MEMORY_NO_DOWNLOAD = "1";

const { MemoryStore } = await import("../index.js");
const { attachService } = await import("../src/service.js");
const { upsertDraft } = await import("../skill-drafts.js");
const { ERROR_TABLE_DDL } = await import("../error-ledger.js");

const store = await MemoryStore.open({ root: dir, dbPath: join(dir, "index", "memory.db") });
store.db.exec(ERROR_TABLE_DDL);

const routes = new Map();
const webServer = {
  register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};
const ctx = { get: (name) => (name === "webServer" ? webServer : undefined), inject: () => {} };
const api = {
  root: dir,
  log: () => {},
  loadConfig: () => ({ gate: "assist", hitMinRel: 0.28 }),
  maskKey: (k) => `sk-…${String(k).slice(-4)}`,
  saveConfig: (p) => p,
};
attachService(ctx, store, api);

/** 假 req/res：handler 是 (req,res)，带 JSON body 的 POST 走 data/end。 */
function reqOf(method, body) {
  const listeners = {};
  const req = {
    method,
    headers: {},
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
function resOf() {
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
async function call(path, body) {
  const res = resOf();
  const method = body === undefined ? "GET" : "POST";
  await routes.get(`/api/dsh-memory${path}`).handler(reqOf(method, body === undefined ? undefined : JSON.stringify(body)), res);
  assert.equal(res.status, 200, `${path} 应 200，实际 ${res.status}: ${res.body.slice(0, 200)}`);
  return res.json;
}

let passed = 0;
const ok = (name) => {
  passed += 1;
  console.log("  ok", name);
};

try {
  // 准备：一条事实 + 一条台账 + 一个 skill 草稿
  const wr = await store.resolveWrite({ scope: "global", subject: "user", predicate: "editor", value: "Neovim 写代码", source_type: "explicit" });
  const factId = wr.id ?? Number(store.db.prepare("SELECT id FROM memory ORDER BY id DESC LIMIT 1").get().id);
  store.db.prepare("INSERT INTO error_ledger (cmd, symptom, root_cause, lesson, hits, status, signature, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "cua click", "窗口不可见", "", "", 4, "undiagnosed", "sig-raw-1", new Date().toISOString(),
  );
  const ledgerId = Number(store.db.prepare("SELECT id FROM error_ledger ORDER BY id DESC LIMIT 1").get().id);
  upsertDraft({ root: dir, title: "面板测试草稿", description: "测 promote", steps: ["一", "二", "三"] });

  // 1. /update：改 value，content_hash 与 FTS 必须同步
  {
    const r = await call("/update", { id: factId, patch: { value: "Neovim 调色", tags: ["editor", "linux"] } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const row = store.db.prepare("SELECT value, content_hash, tags FROM memory WHERE id = ?").get(factId);
    assert.equal(row.value, "Neovim 调色");
    assert.equal(row.tags, JSON.stringify(["editor", "linux"]));
    const newHits = await store.search("调色", "global", 5);
    assert.ok(newHits.some((x) => String(x.id) === String(factId)), "改完 FTS 应能搜到新词");
    const oldHits = await store.search("写代码", "global", 5);
    assert.ok(!oldHits.some((x) => String(x.id) === String(factId)), "旧词不应再命中");
    ok("/update 改值并重建 FTS");
  }

  // 2. /update：空值被拒
  {
    const r = await call("/update", { id: factId, patch: { value: "   " } });
    const body = r.data ?? r;
    assert.equal(body.ok, false);
    assert.equal(body.code, "EMPTY_VALUE");
    ok("/update 拒绝空值");
  }

  // 3. /ledger：列表与筛选
  {
    const all = await call("/ledger", { limit: 10 });
    assert.equal(all.ok, true);
    assert.equal(all.data.total, 1);
    assert.equal(all.data.rows[0].id, ledgerId);
    const undiag = await call("/ledger", { only: "undiagnosed" });
    assert.equal(undiag.data.total, 1);
    const diag = await call("/ledger", { only: "diagnosed" });
    assert.equal(diag.data.total, 0);
    ok("/ledger 列表与未诊断筛选");
  }

  // 4. /ledger-update：补根因要重算签名
  {
    const r = await call("/ledger-update", { id: ledgerId, root_cause: "没先激活窗口", lesson: "点击前先截图确认", where_solution: "AGENTS.md:28" });
    assert.equal(r.ok, true, JSON.stringify(r));
    const row = store.db.prepare("SELECT root_cause, lesson, signature FROM error_ledger WHERE id = ?").get(ledgerId);
    assert.equal(row.root_cause, "没先激活窗口");
    assert.notEqual(row.signature, "sig-raw-1", "改根因必须重算签名");
    const diag = await call("/ledger", { only: "diagnosed" });
    assert.equal(diag.data.total, 1, "补完后应进入已诊断");
    ok("/ledger-update 补根因并重算签名");
  }

  // 5. /normalize：先预览后应用
  {
    await store.resolveWrite({ scope: "global", subject: "用户", predicate: "prefers", value: "先预览再应用", source_type: "explicit" });
    const pre = await call("/normalize", { dryRun: true });
    assert.equal(pre.ok, true);
    assert.ok(Array.isArray(pre.data?.changes ?? pre.changes), "预览应返回 changes");
    const applied = await call("/normalize", { apply: true });
    const payload = applied.data ?? applied;
    assert.ok(payload.updated >= 0, "apply 应返回 updated");
    const left = store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE subject = '用户'").get().n;
    assert.equal(Number(left), 0, "apply 后不应再有 用户 主语");
    ok("/normalize 预览→应用");
  }

  // 6. /probe：返回带阈值判定的命中
  {
    const r = await call("/probe", { q: "调色", limit: 5 });
    assert.equal(r.ok, true, JSON.stringify(r));
    const d = r.data ?? r;
    assert.ok(Array.isArray(d.rows) && d.rows.length > 0, "probe 应有命中");
    assert.equal(typeof d.relMin, "number");
    assert.ok(d.rows.some((x) => String(x.id) === String(factId)));
    ok("/probe 检索调试");
  }

  // 7. /skill：list / promote / remove
  {
    const list = await call("/skill", { action: "list" });
    assert.equal(list.ok, true);
    const items = list.data?.items ?? list.items;
    assert.ok(items.length >= 1, "应有草稿");
    const target = items[0].fileName || items[0].name || items[0].title;
    const pr = await call("/skill", { action: "promote", target, outcome: "success" });
    assert.equal(pr.ok, true, JSON.stringify(pr));
    const after = await call("/skill", { action: "list" });
    const item = (after.data?.items ?? after.items)[0];
    assert.ok(Number(item.successCount ?? item.ok ?? 0) >= 1, "success 计数应 +1");
    const rm = await call("/skill", { action: "remove", target: item.fileName || item.name });
    assert.equal(rm.ok, true, JSON.stringify(rm));
    ok("/skill 列表、推进、删除");
  }

  // 8. /audit：写操作都留痕
  {
    const r = await call("/audit");
    const rows = r.data?.rows ?? r.rows;
    assert.ok(rows.length >= 3, `审计应有记录，实际 ${rows.length}`);
    assert.ok(rows.some((x) => x.action === "update"));
    assert.ok(rows.some((x) => x.action === "ledger-update"));
    assert.ok(rows.some((x) => x.action === "normalize-apply"));
    ok("/audit 记录写操作");
  }

  console.log(`${passed} passed`);
} finally {
  try {
    store.db.close();
  } catch {
    /* ignore */
  }
  rmSync(dir, { recursive: true, force: true });
}
