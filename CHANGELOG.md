# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 新增
- **环境画像层**：注入块新增 `环境画像` 一行（读 `<root>/profile/INDEX.md`，≤380 字），带盘符、解释器路径、截图目录、脚本位置；全文放 `profile/environment.md`、`assets.md`、`projects.md`，缺文件时静默跳过。
- **面板可改了**：新增「修改」页与 8 个写入口——事实行内编辑（`POST /update`，重算 `content_hash`、重建 FTS、重写 markdown）、台账补根因（`POST /ledger` / `/ledger-update`，改 `root_cause` 自动重算签名）、主语归一预览→应用（`POST /normalize`）、检索调试（`POST /probe`，返回 `rel` 与 `relMin` 判定）、skill 推进/删除（`POST /skill`）、写入审计（`GET /audit`，`panel_audit` 表）。所有写操作走白名单字段，越界字段丢弃。
- **数据源页**：`GET /overview` 一次返回事实/片段/归纳/待审/向量/关联/台账/skill 八类计数，以及台账 Top hits、类型与主语分布。
- **设置页可直接填 API Key**：配置页恢复 Key 输入框，保存写入 `config.json`（明文，0600）；取用优先级仍为 `DSH_MEMORY_API_KEY` → `extractor.apiKeyEnv` 指向的变量 → `config.json`，回传一律掩码。
- **一键打开环境变量设置**：配置页「安全与 Key」新增按钮，点击直接弹出 Windows「环境变量」窗口（`POST /open-env`），并给出「新建 → DSH_MEMORY_API_KEY → 粘贴 → 确定 → 重启」提示。

### 修复
- **注入卡片可读性**：命中行改为 `主语·谓词：内容（显式/自动）`，不再输出裸句子与原始 `source_type`；正文上限 80→120 字。
- **硬约束/常驻要点的碎片过滤**：`ruleUsable` 挡掉半句碎片（`还要额外输入这些`、`不会用啊`、`工业时代2之类的东西`、`只有csp`），有效规则（`不是主线少回答`）保留。
- **注入内容转义**：`formatHits` 对事实正文/归纳/关联行做 `& < >` 转义；含 `</memory_hits>` 的记忆不再能闭合块边界。
- **工具侧默认检索范围收紧**：`memory_search` 缺省从「全库并集」改为「global + 当前工作区」；显式 `scope: "all"` 才回到旧行为。
- **文档默认值漂移**：`hits` 10→12、`hitMinRel` 0.12→0.28、`autoMaxPerTurn` 3→2，README/INTRO/CONFIG/TROUBLESHOOTING 同步。
- **镜像同步漏文件**：`sync-mirror.ps1` 补 `docs\*`、`README.md`、`README.en.md`、`README.zh-CN.md`、`CHANGELOG.md`、`LICENSE`；镜像不再缺 docs。
- **staged 自动出口**：`staged.ttlDays`（默认 30 天）到期的草稿自动归档（可恢复，不删）；`archiveStaleStaged` 接进睡眠维护作业。
- **event_time / valid_until**：`memory_store` 新增 `event_time` 参数，以 `event:` 标签落 md；注入卡片显示事件日期。`valid_until` 同时落成 `expires_at`，冲突裁决与过期降权可直接用。
- **中文单字查询**：索引侧没有单字 token，`search()` 对单字中文查询补 `LIKE` 回退，不再查不到「肉」这类词。
- **无向量冲突裁决**：没有 embedder 时用词项 Jaccard ≥0.8 兜底「同一件事改口」，值变不再两条 active 并存。
- **健康检查**：`health` 输出带 `budget` 与 `security.plaintextKey`；`index-stats` 增加反向孤儿 `dbMissingMd`；`rebuild dry=true` 只出计划不执行。
- **面板接口同源校验**：带 `Origin` 的跨站请求 403 `BAD_ORIGIN`；curl/测试无 Origin 时放行。
- **Key 不再写明文**：面板 POST `extractor.apiKey` 返回 `KEY_ENV_ONLY`；只走 `DSH_MEMORY_API_KEY` / `extractor.apiKeyEnv`，旧文件明文仅兼容读取。
- **`/api` 可选 token**：设 `DSH_MEMORY_API_TOKEN` 后，无 Origin 的本地调用必须带 `x-dsh-memory-token`；同源浏览器面板不受影响。
- **设置页同步**：API Key 改为只读状态 + 「清空旧 Key」；新增 `staged.ttlDays`；安全卡显示「旧明文 Key / token 是否启用」。

### 测试
- 新增 `test/fixpack.mjs`（注入转义 + 默认 scope）与 `test/secondbatch.mjs`（event_time / staged TTL / 单字回退 / 无向量冲突 / health），均纳入 `npm test`；`fresh-install.mjs` 一并纳入测试链；`routes-smoke` 补跨站 403。

## [0.4.0] - 2026-11-17

### 新增
- **注入计分改为「采纳回流」**：注入本身不再加分（原 `touch(0.5)`），改为下一轮回看助手文本/工具参数，命中才 `used_count+1 / adopted=1` 并参与排序；消除「最高 access_count 的条目 used_count=0、靠曝光自我强化」。
- **注入尾部带状态行** `<memory_state active=… hits=… dropped=…/>`；空命中轮也说明「本轮无相关记忆（候选 N，全被阈值挡）」，「不记得」与「没查」可区分。
- **后台维护统一为睡眠调度**：空闲 ≥30 分钟 + 夜间窗口 + 每夜调用上限；向量/抽取/维护/重放四作业可断点续跑（启用 `jobs` 表）。
- **`/diag` 只读诊断端点**：库未打开也能挂上并报 `initError`，面板不再把「库坏了」误报成「插件未启用」。
- **设置页可调项 22 → 49**：注入条数/阈值/字符、关联图、遗忘、融合权重、睡眠、重放等标量全部可点。
- **决策/教训/技能三模式接通真实数据源**：`predicate` 推导 `mtype`、教训读 `error_ledger`、技能读 `skills-drafts/`；移除永远为空的 `node` 模式。

### 修复
- **长会话永久不再注入记忆**：注入配额的滑动窗口错误地以 `session_state` 的 `MAX(turn)` 为锚，而该表只在注入成功时写入；6 次配额用满后 `MAX(turn)` 不再前进，`sessionInjects()` 永远返回满额，之后每轮都被 `已达会话注入上限` 拦截（实测一个会话被拦 525 次）。现改为以**当前轮**为锚：窗口内限次，滑出后自动恢复。`sessionInjects` 保留无当前轮时的旧锚点回退。
- `memory_health` 周报恒 0：`facts_added_7d` / `recall_miss_7d` 用 ISO 字符串与 INTEGER 毫秒比较，永远判不出「7 天内」。
- `memory_store` 冲突提示指向已折叠的 `memory_review`，改为 `memory_admin action=review`。
- 文档漂移：`docs/CONFIG.md` 默认值与 `DEFAULTS` 逐项对齐、`docs/UI.md` 标签页数、README 的 API 前缀、`docs/INSTALL.md` 卸载路径，`docs/PRIVACY.md` 补 `memory.log` 落盘项。

## [0.3.1] - 2026-11-11

### 修复
- **发布即崩**：`index.js` 从 `./p1.js` 导入，但 `package.json` 的 `files` 未包含 `p1.js`，装完启动 `ERR_MODULE_NOT_FOUND`；已补入白名单。
- **默认数据根不一致**：`skill-drafts.js` / `error-ledger.js` 硬编码 `D:dsh-memory`，与 `resolveRoot()` 的 `~/.dsh-memory` 冲突；统一走 `resolveRoot()`。
- **安装被 pnpm 拦成 exit 1**：`optionalDependencies` 里的 `onnxruntime-node` 带 postinstall，pnpm `strictDepBuilds` 拒绝执行 → `dsh plugin add` 失败 → 插件装上了却永不挂载。已移出依赖（`embed.js` 本就是动态 import + 失败降级），向量检索改为按需自装。
- 旧库探测 `legacyRoots()` 不再猜盘符，只在显式设置 `DSH_MEMORY_LEGACY_ROOT` 时启用。
- 测试夹具与注释去个人化（姓名、学校、本机路径），全仓不再出现作者机器路径。

### 新增
- `test/fresh-install.mjs`：空数据根 → 首次启动建库 → 写入 → 检索 → 重开仍可检索。
- `.gitattributes`：统一 LF，避免 Windows 检出时行尾漂移。
- 文档：零硬依赖说明、`DSH_MEMORY_NO_DOWNLOAD=1` 离线开关、pnpm `ERR_PNPM_IGNORED_BUILDS` 处置；向量检索改为按需安装 `onnxruntime-node`。

## [0.3.0] - 2026-11-11

### 变更
- 面板 UI 全面重做：六个页签（概览 / 浏览 / 审批 / 维护 / 配置 / 日志），数据全部经宿主接口获取，不再依赖旧的单页模板。
- 入口改为双通道：`settings.section` 挂完整设置页，`sidebar.pannellist` 只显示图标与角标（待审 + 草稿数量），另注册 `mount("main")` 页承载同一面板。

### 新增
- `GET /diag`：存储与引擎自检 + 最近 30 行日志（读 `memory.log` 尾部 32KB，敏感字段脱敏）。
- `POST /browse`：跨数据源浏览，支持 `facts / archive / staged / timeline / skill / lesson / decision / node / error / all` 与 `mtype` 过滤（原 `/list` 只能按 `status` 过滤）。
- `POST /pin`：面板内钉选 / 取消钉选（写 `memory.pinned`，`pin_source='manual'`）。
- `/stats` 增补 `subjects`（Top 10 主语分布）与 `modes`（按记忆类型计数，`error` 取错误台账）。
- 新增 `test/client-smoke.mjs`：用 React 替身加载 client bundle，断言三个槽位均已注册、`inject` 完整、正常数据可渲染、全 401 时出现 401 提示，纳入 `npm test`。

### 修复
- `package.json` 的 `files` 字段只有 13 条重复的 `"README*.md"`，发布包会漏掉 `client/`、`src/`、`index.js`、`icon.svg`、`locale/` 等运行时必需文件；已改为完整白名单。
- 面板不再在接口异常时白屏：统一按 `{ok, data}` 双层判断（业务失败也返回 200），失败时显示含 `HTTP <status>`、请求路径与 base 的红条并提供重试；401/404 另有专属说明。

## [0.2.1] - 2026-11-11

### 新增
- 错误台账自动起草 skill：同一 signature 第 2 次复现（`hits>=2`）时，`error-ledger.report()` 经 `onReport` 钩子交给 `upsertDraft` 生成草稿（标题含签名前缀，同标题幂等更新；现象/根因/做法不足 3 条不起草）。
- 常驻卡新增一行：工具调用失败且可归因（坏路径/坏 API/环境）时用 `memory_error report` 记一条，同坑再现先 `search`；`rulesChars` 800→880。
- 新增 `test/auto-draft.mjs` 回归，纳入 `npm test`。

## [0.1.3] - 2026-11-10

### 修复
- 向量模型：优先从旧数据目录复制，其次按「自定义端点 → hf-mirror → huggingface」回退下载；解决国内网络下首次下载失败导致退化为纯 FTS。

## [0.1.2] - 2026-11-10

### 修复
- 设置面板同时注册到 `settings.section` 与 `sidebar.panellist` 两个槽位，任一存在即可显示（此前只挂设置页，找不到入口）。
- 插件描述改为中文（插件列表里显示的那段）。

## [0.1.1] - 2026-11-10

### 变更
- 设置页全面中文化，首页改为「配置」tab：先改项（记忆库路径、LLM 抽取开关、API Key、接口地址、模型名）置顶，常用与进阶在后。
- 每个配置项带 ⓘ 悬停中文说明。
- 新增按钮：选择记忆库目录（系统原生目录选择框）、打开数据目录（资源管理器）、导出记忆（系统原生另存为）。
- 代码内日志与用户可见报错中文化；`papers.js` 的 OCR 判定改为按错误码而不是英文文案。

## [0.1.0] - 2026-11-10

首个可发布版本（M1）。

### 新增
- 本地长期记忆存储：SQLite（`node:sqlite`）+ FTS5/BM25 检索，数据默认在 `~/.dsh-memory`。
- 可选本地向量检索：`bge-small-zh-v1.5`（onnxruntime-node），首次按需下载；缺模型/缺依赖自动降级纯 FTS，不阻塞启动。
- 混合检索：向量与 BM25 结果经 RRF 融合排序。
- 注入闸门 `gate`：`off` / `shadow` / `assist` 三档，按回合注入命中卡。
- 规则自动抽取：默认关 LLM 抽取，零 API 花费；填了 key 也需显式开 `extractor.enabled`。
- 记忆关系图：命中记忆带出一跳邻居并自动建边。
- 可逆遗忘：按权重降权/归档，绝不自动删除；软删进 trash 可恢复。
- 待审队列：冲突记忆可 approve / reject。
- 论文库：导入本地 PDF/md/txt，分块索引后与记忆并用检索。
- 工具族：`memory_store`、`memory_search`、`memory_get`、`memory_recall`、`memory_link`、`memory_admin`、`memory_health`、`memory_abstract`、`paper`。
- 配置模块：`SCHEMA_VERSION = 2`，v1 自动迁移；`DSH_MEMORY_ROOT` 可覆盖根目录，支持从旧目录搬库。
- 文档：`README.md` 与 `README.zh-CN.md`。

### 说明
- 需要 Node.js >= 22.5（`node:sqlite`）。
- 不联网、不填 key 也能用：此时只有规则抽取 + 检索。