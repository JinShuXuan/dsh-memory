# eval/ — 记忆插件 P0 评测集

> 口径与来源：`D:\dsh-repo\dialogues\2026-12-09-memory-v2\landing\01-p0-eval.md`
> 冻结日期：2026-12-09 ｜ 快照：`eval/snapshot-20261209.db`（VACUUM INTO 单文件）

## 目录

| 路径 | 用途 | 进 npm 包 |
|---|---|---|
| `metrics.mjs` | 一键指标：P@1 / recall@5 / recall@5_inject / MRR@5 / precision@5 / 负样本注入误命中率 / 注入字符 p50-p95 / 同 subject top3 重复 / 延迟 | 是 |
| `lib/leak.mjs` | 3-gram 泄露检查（jaccard≥0.2 主口径，coverMin≥0.5、longestRun≥8 为辅） | 是 |
| `data/gold.jsonl` | 30 条正样本（20 A / 10 B） | 否 |
| `data/negatives.jsonl` | 10 条负样本（out_of_corpus 4 / near_miss 4 / chitchat 2） | 否 |
| `data/.holdout/holdout.jsonl` | 10 条留出样本，P0 只跑一次 | 否 |
| `data/baseline.json` | 基线冻结结果 | 否 |
| `data/snapshot-*.db` | 冻结快照（29MB） | 否 |
| `.run/` | 每次跑的副本（db+pin config），可删 | 否 |

## 用法

```powershell
cd D:\学习资料\Downloads\无聊\dsh-memory
# 泄露检查（必须 0）
node eval/lib/leak.mjs --gold eval/data/gold.jsonl --fail-over 0
# 基线（首次）
node eval/metrics.mjs --db eval/snapshot-20261209.db --write-baseline
# 回归对比（P1/P2 之后）
node eval/metrics.mjs --db eval/snapshot-20261209.db --out eval/data/runs/after-p1.json
# 留出集（只在最终验收跑，P1-P3 期间禁止）
node eval/metrics.mjs --db eval/snapshot-20261209.db --holdout
```

## 口径写死（改动需新评审）

- 检索调用 `store.search(q, scope, 50)`，两路 scope（global + 该 session 的 workspace），按 id 取 max rel 合并降序
- 注入过滤照抄 `index.js:5804-5831`（archived 丢、rel<hitMinRel 且非 intent 丢、auto 每轮 ≤autoMaxPerTurn、按 hits 截断）
- 指标含义见 metrics.mjs 输出 JSON 的 `aggregates`
- **只测 `stage='active'` 的事实**：`stage='staged'` 的草稿不进默认检索，混入会把基线绑在看不见的数据上（2026-12-09 实测：v1 题全 staged，P@1 全 0；换 active 后 P@1=0.63）
- 快照与配置成对冻结：`.run/<stamp>/` 里复制 db + 写 pin config（`sleep.enabled=false`），`MemoryStore.open` 会 migrate/DELETE 向量，必须用副本

## 当前基线（2026-12-09）

| 指标 | gold 30 | holdout 10 |
|---|---|---|
| P@1 | 0.6333 | 0.5 |
| recall@5 | 0.7 | 0.6 |
| recall@5_inject | 0.6333 | 0.5 |
| MRR@5 | 0.6667 | 0.55 |
| 负样本注入误命中率 | 0.3 | — |
| 注入字符 p50 / p95 | 319 / 427（P1 后） | 282 / 393 |
| 延迟 p50 / p95 | 26 / 30 ms | 22 / 32 ms |

> `baseline.json` / `holdout-baseline.json` 是冻结值；P1/P2 验收用 `--out` 生成新 run 对比，不覆盖基线。
