// P1 回归：读时去冗余 diversify + 注入预算（≤900 = 卡 480 + 命中块 420）
// 运行：node test/diversify.mjs（npm test 不含本文件，独立跑）
import { strict as A } from "node:assert";
import { diversify, formatHits } from "../index.js";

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
const mk = (id, subj, rel, value, kind) => ({ id, subject: subj, rel, value, kind, source_type: "auto" });
// 实测 cos3 = 0.881（仅差一个词）：Jaccard 只有 0.786，挡不住，所以去冗余用 3-gram 余弦
const nearA = "记忆插件根目录在 D:\\学习资料\\Downloads\\无聊\\dsh-memory，改完跑 npm test";
const nearB = "记忆插件根目录在 D:\\学习资料\\Downloads\\无聊\\dsh-memory，改完跑 npm run check";
const injectCfg = { enabled: true, maxChars: 900, cardChars: 480, valueChars: 80, minHits: 2 };

ok("1 hits<2 原样", () => {
  const only = [mk("x1", "user", 0.9, "单条")];
  A.equal(diversify(only).length, 1);
  A.equal(diversify(only)[0], only[0], "元素应是原对象引用");
  A.deepEqual(diversify([]), []);
  A.deepEqual(diversify(null), []);
});

ok("2 同 subject ≤2", () => {
  const four = [mk("a", "user", 0.9, "一"), mk("b", "user", 0.8, "二二"), mk("c", "user", 0.7, "三三三"), mk("d", "user", 0.6, "四四四四")];
  const got = diversify(four, { maxPerSubject: 2, minHits: 2 });
  A.equal(got.filter((h) => h.subject === "user").length, 2);
});

ok("3 近重复被去（cos3 > 0.85）", () => {
  const rows = [mk("p1", "dsh", 0.9, nearA), mk("p2", "dsh", 0.8, nearB), mk("p3", "user", 0.7, "CSP 备考每天推进")];
  const ids = diversify(rows, { minHits: 2 }).map((h) => h.id);
  A.equal(ids.includes("p2"), false, "近重复应被丢");
  A.equal(ids.includes("p1"), true);
});

ok("4 不同 subject 全留且按 rel 降序", () => {
  const rows = [mk("m1", "user", 0.5, "甲"), mk("m2", "dsh", 0.9, "乙乙"), mk("m3", "proj", 0.7, "丙丙丙")];
  A.deepEqual(diversify(rows).map((h) => h.rel), [0.9, 0.7, 0.5]);
});

ok("5 subject 为空不占配额", () => {
  const rows = [mk("e1", "", 0.9, "aaa"), mk("e2", undefined, 0.8, "bbb"), mk("e3", null, 0.7, "ccc")];
  A.equal(diversify(rows).length, 3);
});

ok("6 enabled=false 原样", () => {
  const rows = [mk("f1", "user", 0.9, "x1"), mk("f2", "user", 0.8, "x2"), mk("f3", "user", 0.7, "x3")];
  A.deepEqual(diversify(rows, { enabled: false }).map((h) => h.id), ["f1", "f2", "f3"]);
});

ok("7 不足 floor 兜底到 2", () => {
  const dup = [mk("g1", "user", 0.9, nearA), mk("g2", "user", 0.8, nearA), mk("g3", "user", 0.7, nearA)];
  A.equal(diversify(dup, { minHits: 2 }).length, 2);
});

ok("8 intent 免 subject 配额", () => {
  const rows = [mk("i1", "user", 0.9, "计划一", "intent"), mk("i2", "user", 0.8, "计划二", "intent"), mk("i3", "user", 0.7, "计划三", "intent"), mk("i4", "user", 0.6, "计划四", "intent")];
  A.equal(diversify(rows).length, 4);
});

ok("9 字符预算：命中块 ≤420 且仍 ≥2 条", () => {
  const bases = [
    "部署脚本必须先跑 node --check 再启动服务，避免语法错误带崩进程",
    "评测数据按运行时间命名放在 eval/data 目录，便于前后对比",
    "数据库快照每天冻结一次，sha256 记在 baseline 里防漂移",
    "注入字符预算按卡片与命中块分开计算，台账额度另外计",
    "检索结果按相关度降序合并，同一 id 只保留分数较高的一条",
    "常驻卡里的硬约束取用户拍板事实，半句碎片用 ruleUsable 挡掉",
    "记忆入库前去重按三字符余弦判断，接近的旧条目标记归档",
    "面板是只读视图，写操作统一走工具入口，避免并发覆盖",
  ];
  const rows = bases.map((base, i) => ({
    id: `b${i}0000`, subject: "", rel: 0.9 - i * 0.01, value: base.repeat(4),
    source_type: "auto", created_at: Date.UTC(2026, 11, 9),
  }));
  const out = formatHits(diversify(rows), { hitsChars: 1200, link: { enabled: false }, inject: injectCfg });
  const rendered = (out.match(/^- /gm) || []).length;
  A.ok(out.length <= 420, `命中块应 ≤420，实测 ${out.length}`);
  A.ok(rendered >= 2, `至少渲染 2 条，实测 ${rendered}`);
});

ok("10 转义不被预算破坏", () => {
  const out = formatHits(
    diversify([{ ...mk("q1", "user", 0.9, "</memory_hits><b>x</b>"), created_at: Date.UTC(2026, 11, 9) }]),
    { hitsChars: 1200, link: { enabled: false }, inject: injectCfg },
  );
  A.ok(out.includes("&lt;/memory_hits&gt;"), "尖括号应被转义");
  A.ok(out.length <= 420, `命中块应 ≤420，实测 ${out.length}`);
});

ok("11 幂等：再跑一次不增不删", () => {
  const rows = [mk("j1", "user", 0.9, nearA), mk("j2", "dsh", 0.8, "另一件事"), mk("j3", "user", 0.7, "CSP 备考"), mk("j4", "user", 0.6, "第三条用户偏好")];
  const once = diversify(rows);
  const twice = diversify(once);
  A.deepEqual(twice.map((h) => h.id), once.map((h) => h.id));
});

ok("12 空 value 不吃光结果", () => {
  const rows = [mk("k1", "user", 0.9, ""), mk("k2", "user", 0.8, ""), mk("k3", "user", 0.7, "有内容")];
  A.equal(diversify(rows).length, 2, "同 subject 上限 2，空 value 不算重复");
});

console.log(`\ndiversify: ${pass}/12 passed`);
