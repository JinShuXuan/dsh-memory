// second batch 回归：event_time 标签 / staged TTL / 单字回退 / 无向量冲突 / health
import { strict as A } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "dshmem-b2-"));
process.env.DSH_MEMORY_ROOT = dir;
process.env.DSH_MEMORY_NO_DOWNLOAD = "1";
const { MemoryStore, formatHits } = await import("../index.js");

let pass = 0;
const ok = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}: ${error.message}`);
    process.exitCode = 1;
  }
};

const dbPath = join(dir, "index", "memory.db");
const store = await MemoryStore.open({ root: dir, dbPath });
const write = (value, extra = {}) =>
  store.resolveWrite({
    scope: "global",
    subject: "user",
    predicate: "noted",
    value,
    source_type: "user_explicit",
    ...extra,
  });

await ok("event_time 标签进注入日期", async () => {
  const r = write("2026-11-18 报名 CSP", { tags: ["event:2026-11-18"] });
  A.ok(r.action === "insert" || r.action === "merge", JSON.stringify(r));
  const hits = await store.search("报名", "global", 5);
  A.ok(hits.length > 0, "search should hit");
  const out = formatHits([hits[0]], { hitsChars: 1200, link: { enabled: false } }, [], {});
  A.ok(out.includes("[2026-11-18]"), out.slice(0, 160));
});

await ok("staged 超 TTL 自动归档", async () => {
  const r = store.resolveWrite({
    scope: "global",
    subject: "user",
    predicate: "idea",
    value: "一个还没验证的想法",
    source_type: "auto",
    stage: "staged",
  });
  const id = r.id ?? store.db.prepare("SELECT id FROM memory WHERE value = ?").get("一个还没验证的想法")?.id;
  A.ok(id, "staged row should exist");
  store.db.prepare("UPDATE memory SET created_at = ? WHERE id = ?").run(Date.now() - 40 * 86400000, id);
  const out = store.archiveStaleStaged({ ttlDays: 30 });
  A.ok(out.archived >= 1, JSON.stringify(out));
  const row = store.db.prepare("SELECT status FROM memory WHERE id = ?").get(id);
  A.equal(row.status, "archived");
});

await ok("单字中文查询回退", async () => {
  write("牛肉面", { predicate: "food" });
  const hits = await store.search("肉", "global", 5);
  A.ok(hits.some((h) => String(h.value).includes("牛肉面")), JSON.stringify(hits.map((h) => h.value)));
});

await ok("无向量时词项兜底冲突裁决", async () => {
  write("记住以后部署都用 pnpm 这个包管理器", { predicate: "deploy" });
  write("记住以后部署都用 npm 这个包管理器", { predicate: "deploy" });
  const rows = store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE predicate = 'deploy' AND status = 'active'").get();
  A.equal(Number(rows.n), 1, "same slot should keep one active row");
});

await ok("valid_until 落成 expires_at", async () => {
  const r = write("年底到期", { predicate: "exp_test", tags: ["until:2026-12-31"] });
  const row = store.db.prepare("SELECT expires_at FROM memory WHERE id = ?").get(r.id);
  A.ok(Number(row.expires_at) > 0, JSON.stringify(row));
});

await ok("同值重写 event 标签后写为准", async () => {
  const a = write("重写事件", { predicate: "ev_merge", tags: ["event:2026-11-18"] });
  write("重写事件", { predicate: "ev_merge", tags: ["event:2026-12-01"] });
  const tags = JSON.parse(store.db.prepare("SELECT tags FROM memory WHERE id = ?").get(a.id).tags);
  A.equal(tags.filter((t) => t.startsWith("event:")).length, 1);
  A.equal(tags.find((t) => t.startsWith("event:")), "event:2026-12-01");
});

await ok("rebuildFts 后 event 日期仍在", async () => {
  store.rebuildFts();
  const hits = await store.search("报名", "global", 5);
  A.ok(hits.length > 0, "search should hit after rebuild");
  const out = formatHits([hits[0]], { hitsChars: 1200, link: { enabled: false } }, [], {});
  A.ok(out.includes("[2026-11-18]"), out.slice(0, 160));
});

await ok("软删不误报 dbMissingMd", async () => {
  const r = write("待删的", { predicate: "soft_del" });
  store.remove({ idOrSuffix: r.id, reason: "test" });
  const st = store.indexStats();
  A.equal(st.orphans.dbMissingMd, 0);
});

await ok("staged ttlDays=0 关闭且归档幂等", async () => {
  const r = store.resolveWrite({
    scope: "global",
    subject: "user",
    predicate: "ttl",
    value: "ttl 边界",
    source_type: "auto",
    stage: "staged",
  });
  store.db.prepare("UPDATE memory SET created_at = ? WHERE id = ?").run(Date.now() - 40 * 86400000, r.id);
  A.equal(store.archiveStaleStaged({ ttlDays: 0 }).archived, 0);
  A.ok(store.archiveStaleStaged({ ttlDays: 30 }).archived >= 1);
  A.equal(store.archiveStaleStaged({ ttlDays: 30 }).archived, 0);
});

await ok("非法 event/until 日期被忽略", async () => {
  const r = write("坏日期", { predicate: "bad_date", tags: ["event:2026-13-45", "until:2026-02-30"] });
  const tags = JSON.parse(store.db.prepare("SELECT tags FROM memory WHERE id = ?").get(r.id).tags);
  A.equal(tags.some((t) => /^(event|until):/.test(t)), false);
});

await ok("无向量不误并不同实体", async () => {
  write("项目甲 的测试命令是 npm test", { predicate: "proj_cmd" });
  write("项目乙 的测试命令是 npm test", { predicate: "proj_cmd" });
  const n = store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE predicate = 'proj_cmd' AND status = 'active'").get().n;
  A.equal(Number(n), 2);
});

await ok("同值空 tags 重写保留旧 event/until", async () => {
  const a = write("保留标签", { predicate: "keep_tags", tags: ["event:2026-01-05", "until:2026-12-31"] });
  write("保留标签", { predicate: "keep_tags" });
  const tags = JSON.parse(store.db.prepare("SELECT tags FROM memory WHERE id = ?").get(a.id).tags);
  A.ok(tags.includes("event:2026-01-05"), JSON.stringify(tags));
  A.ok(tags.includes("until:2026-12-31"), JSON.stringify(tags));
});

await ok("归档 staged 不再出现在 staged 列表", async () => {
  const r = store.resolveWrite({
    scope: "global",
    subject: "user",
    predicate: "staged_list",
    value: "归档后不可见",
    source_type: "auto",
    stage: "staged",
  });
  store.db.prepare("UPDATE memory SET created_at = ? WHERE id = ?").run(Date.now() - 40 * 86400000, r.id);
  store.archiveStaleStaged({ ttlDays: 30 });
  const list = await store.search("", "global", 20, "staged");
  A.ok(!list.some((h) => h.id === r.id), JSON.stringify(list.map((h) => h.id)));
});

await ok("无模型时 health 不因 vecPending 变红", async () => {
  const st = store.indexStats();
  A.equal(st.healthy, true, JSON.stringify(st));
});

await ok("软删后存活计数不再虚高", async () => {
  const st = store.indexStats();
  const live = store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE deleted_at IS NULL").get().n;
  A.equal(Number(st.rows.memory), Number(live), JSON.stringify(st.rows));
});

await ok("health 带预算与反向孤儿", async () => {
  const st = store.indexStats();
  A.ok("dbMissingMd" in st.orphans, "orphans.dbMissingMd missing");
  const b = store.budgetState();
  A.ok(Number.isFinite(Number(b.limit)) && Number.isFinite(Number(b.used)), JSON.stringify(b));
});

try {
  store.db.close();
} catch {
  /* closed */
}
rmSync(dir, { recursive: true, force: true });
console.log(`secondbatch: ${pass} passed`);
