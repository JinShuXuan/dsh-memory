// DSH 设置页 · 记忆库面板（React，无 JSX，无构建步骤）
// 加载形状由宿主约定：window.__ModuleLoader__.load({ id, factory(require) })
// 三个入口共用同一数据层：settings.section（完整页）、main（完整页，key 与 id 相同）、
// sidebar.pannellist（纯图标列表，放图标 + badge，title 提示「设置 → 记忆库」）。
window.__ModuleLoader__.load({
  id: "@jinshuxuan/dsh-memory",
  factory: (require) => {
    const module = { exports: {} };

    try {
      const React = require("react");
      const h = React.createElement;
      const NS = "dsh-memory";

      // ── 路由前缀：宿主侧固定挂在 /api/dsh-memory（src/service.js 的 API_PREFIX）────
      const API_BASES = ["/api/dsh-memory"];
      let apiBase = API_BASES[0];
      let probeCache = null;

      class ApiError extends Error {
        constructor(message, info = {}) {
          super(message);
          this.name = "ApiError";
          this.status = Number(info.status || 0);
          this.path = info.path || "";
          this.base = info.base || "";
          this.code = info.code || "";
        }
      }

      function where(base) {
        const origin = typeof window !== "undefined" && window.location ? String(window.location.origin || "") : "";
        return origin && base.startsWith("/") ? origin + base : base;
      }

      function resetProbe() {
        probeCache = null;
        apiBase = API_BASES[0];
      }

      /** 探测所有前缀；返回能通的 base 与 /diag 数据。失败时保留每个前缀的状态供面板展示。 */
      async function probe() {
        if (probeCache) return probeCache;
        probeCache = (async () => {
          const tried = [];
          for (const base of API_BASES) {
            try {
              const res = await fetch(base + "/diag", {
                method: "GET",
                headers: { accept: "application/json", "x-dsh-memory-panel": "1" },
                credentials: "same-origin",
              });
              let json = null;
              try {
                json = await res.json();
              } catch {
                json = null;
              }
              tried.push({ base, status: res.status, ok: res.ok && Boolean(json) });
              if (res.ok && json) {
                apiBase = base;
                return { ok: true, base, diag: json.data !== undefined ? json.data : json, tried };
              }
            } catch (error) {
              tried.push({ base, status: 0, ok: false, error: String(error?.message || error) });
            }
          }
          return { ok: false, base: apiBase, tried };
        })();
        return probeCache;
      }

      /** 统一调用：非 2xx 与 {ok:false} 都抛 ApiError，错误里带 status/path/base。 */
      async function call(path, method = "GET", body) {
        const base = apiBase || API_BASES[0];
        const res = await fetch(base + path, {
          method,
          credentials: "same-origin",
          headers: body ? { "content-type": "application/json", "x-dsh-memory-panel": "1" } : { accept: "application/json", "x-dsh-memory-panel": "1" },
          body: body ? JSON.stringify(body) : undefined,
        });
        let json = null;
        try {
          json = await res.json();
        } catch {
          json = null;
        }
        if (!res.ok) {
          throw new ApiError(json?.message || `请求失败（HTTP ${res.status}）`, {
            status: res.status,
            path,
            base,
            code: json?.code,
          });
        }
        if (json && json.ok === false) {
          const inner = json.data || {};
          throw new ApiError(json.message || inner.message || inner.code || "操作未成功", {
            status: res.status,
            path,
            base,
            code: json.code || inner.code,
          });
        }
        return json && json.data !== undefined ? json.data : json;
      }

      /**
       * T1（错误归因）：可选探一次 /diag，用来展示 initError / logPath 等真因。
       * A1 的 /diag 字段可能缺席，任何失败都静默返回 null → 面板退回旧文案。
       */
      async function fetchDiagFallback(base) {
        try {
          const res = await fetch(String(base || apiBase || API_BASES[0]) + "/diag", {
            method: "GET",
            credentials: "same-origin",
            headers: { accept: "application/json", "x-dsh-memory-panel": "1" },
            cache: "no-store",
          });
          if (!res.ok) return null;
          const json = await res.json();
          return json && json.data !== undefined ? json.data : json;
        } catch {
          return null;
        }
      }

      // ── 小工具 ─────────────────────────────────────────────────────────────
      const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("zh-CN") : String(v ?? 0));
      // 维护页时间戳统一格式（睡眠作业 updated_at 是毫秒数）
      const fmtTime = (v) => {
        const ms = Number(v);
        return ms > 0 ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—";
      };
      const getPath = (obj, key) => String(key).split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
      const setPath = (obj, key, value) => {
        const keys = String(key).split(".");
        const last = keys.pop();
        let cur = obj;
        for (const k of keys) {
          if (cur[k] == null || typeof cur[k] !== "object") cur[k] = {};
          cur = cur[k];
        }
        cur[last] = value;
        return obj;
      };
      const MODE_LABEL = {
        facts: "事实", skill: "技能", lesson: "教训", decision: "决策", error: "错误台账",
        staged: "待审/K 线", archive: "归档", timeline: "时间线", all: "全部", trash: "回收站",
      };
      // 2026-11-17（A7）：node 入口删除（mtype 里永远没有 node，只留空页）；教训/技能现在有真实数据源
      const MODE_KEYS = ["facts", "skill", "lesson", "decision", "error", "staged", "archive", "timeline", "trash"];

      // 主题无关：只用 currentColor / inherit + 中性半透明底，深浅色自动跟随。
      const LINE = "1px solid rgba(127,127,127,.28)";
      const SOFT = "rgba(127,127,127,.10)";
      const S = {
        line: LINE,
        soft: SOFT,
        soft2: "rgba(127,127,127,.18)",
        dim: { opacity: 0.66 },
        row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
        btn: {
          padding: "4px 10px", borderRadius: 8, border: "1px solid rgba(127,127,127,.35)",
          background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13, lineHeight: 1.6,
        },
        card: { border: LINE, borderRadius: 10, padding: "10px 12px", background: SOFT },
        input: {
          padding: "4px 8px", borderRadius: 8, border: LINE, background: "transparent",
          color: "inherit", fontSize: 13, minWidth: 120,
        },
        danger: { color: "var(--danger, #e05252)" },
        ok: { color: "var(--success, #3aa675)" },
        accent: { color: "var(--accent, #4c8dff)" },
      };

      const T = {
        title: "记忆库",
        connecting: "连接中…", connected: "已连接", failed: "连接失败", probing: "探测中…",
        retry: "重试", refresh: "刷新", loading: "加载中…", empty: "没有数据", failed2: "失败",
        save: "保存", saving: "保存中…", saved: "已保存", restart: "保存后需重启 DSH 才生效",
        search: "搜索", prev: "上一页", next: "下一页", close: "收起", detail: "详情",
        tabs: { overview: "概览", sources: "数据源", edit: "修改", browse: "浏览", review: "审批", maintenance: "维护", config: "配置", log: "日志" },
      };

      // ── 原子组件 ───────────────────────────────────────────────────────────
      function Btn(props) {
        const { children, onClick, disabled, danger, title, style, type } = props || {};
        return h(
          "button",
          {
            type: type || "button",
            title,
            disabled,
            onClick,
            style: { ...S.btn, ...(danger ? S.danger : null), ...(disabled ? { opacity: 0.5, cursor: "default" } : null), ...style },
          },
          children,
        );
      }

      function Card(props) {
        return h("div", { style: { ...S.card, ...(props?.style || null) } }, props?.children);
      }

      function Dim(props) {
        return h("span", { style: { ...S.dim, fontSize: 12 } }, props?.children);
      }

      function Stat(props) {
        const { label, value, hint } = props || {};
        return h(
          "div",
          { style: { ...S.card, minWidth: 96, flex: "1 1 96px" } },
          h("div", { style: { fontSize: 11, opacity: 0.62 } }, label),
          h("div", { style: { fontSize: 20, fontWeight: 600, lineHeight: 1.4 } }, value),
          hint ? h("div", { style: { fontSize: 10, ...S.dim } }, hint) : null,
        );
      }

      /** 纯 CSS 横向条，不引图表库。 */
      function Bars(props) {
        const { items, labelKey, valueKey, empty } = props || {};
        const rows = Array.isArray(items) ? items : [];
        if (!rows.length) return h(Dim, null, empty || T.empty);
        const max = rows.reduce((m, r) => Math.max(m, Number(r[valueKey]) || 0), 0) || 1;
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6 } },
          rows.map((r) =>
            h(
              "div",
              { key: String(r[labelKey] ?? Math.random()), style: { display: "flex", alignItems: "center", gap: 8, fontSize: 12 } },
              h("span", { style: { width: 110, flex: "0 0 110px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.85 } }, String(r[labelKey] ?? "—")),
              h("span", { style: { flex: 1, height: 8, borderRadius: 999, background: S.soft2, overflow: "hidden" } },
                h("span", { style: { display: "block", height: "100%", width: `${Math.round(((Number(r[valueKey]) || 0) / max) * 100)}%`, background: "currentColor", opacity: 0.55, borderRadius: 999 } }),
              ),
              h("span", { style: { width: 44, textAlign: "right", fontVariantNumeric: "tabular-nums" } }, n(r[valueKey])),
            ),
          ),
        );
      }

      /** 进度条：value/max，封顶 100%。 */
      function Meter(props) {
        const val = Number(props?.value) || 0;
        const max = Number(props?.max) || 0;
        const pct = max > 0 ? Math.max(0, Math.min(100, Math.round((val / max) * 100))) : 0;
        return h(
          "div",
          { style: { height: 6, borderRadius: 999, background: S.soft2, overflow: "hidden", marginTop: 6 } },
          h("div", { style: { width: `${pct}%`, height: "100%", borderRadius: 999, background: props?.tone || "var(--accent,#4c8dff)" } }),
        );
      }

      /** 一行命令 + 复制按钮：Key 只放环境变量，面板不落盘。 */
      function CopyCmd(props) {
        const text = String(props?.text || "");
        const [msg, setMsg] = React.useState("");
        const copy = async () => {
          try {
            await navigator.clipboard.writeText(text);
            setMsg("已复制");
          } catch {
            setMsg("复制失败");
          }
          setTimeout(() => setMsg(""), 1800);
        };
        return h(
          "div",
          { style: { ...S.row, gap: 6, flexWrap: "nowrap" } },
          h("code", { style: { ...S.input, flex: "1 1 240px", fontFamily: "ui-monospace, Consolas, monospace", fontSize: 12, whiteSpace: "nowrap", overflowX: "auto" } }, text),
          h(Btn, { onClick: () => void copy() }, msg || "复制"),
        );
      }

      function StateBlock(props) {
        const { phase, error, onRetry, children } = props || {};
        if (phase === "loading") return h("div", { style: { ...S.dim, padding: 16, fontSize: 13 } }, T.loading);
        if (phase === "error") return h(ErrorBanner, { error, onRetry });
        return children;
      }

      // T1（错误归因）：404/网络失败时优先报库初始化的真因（/diag 的 initError），
      // 拿不到就退回原文案，不改变既有排查路径。
      const initErrorOf = (extra) => extra?.initError || extra?.init_error || extra?.initErr || null;
      const logPathOf = (extra) => {
        const raw = extra?.logPath || extra?.log_path || extra?.logFile || extra?.log_file || extra?.logPaths || extra?.log_paths;
        const first = Array.isArray(raw) ? raw[0] : raw;
        return first ? String(first) : null;
      };
      const STATUS_TEXT = (status, extra) => {
        const initError = initErrorOf(extra);
        if (status === 401) return "HTTP 401 · 未登录：请从 DSH 界面打开（独立地址 /ui 没有登录态）";
        if (status === 404) {
          return initError
            ? `记忆库未就绪：${initError}`
            : "HTTP 404 · host 路由未挂载：检查 dsh-memory 插件是否启用";
        }
        if (!status) return initError ? `记忆库未就绪：${initError}` : "网络不可达：host 未响应";
        return `HTTP ${status}`;
      };

      function ErrorBanner(props) {
        const { error, onRetry, tried, diag } = props || {};
        const status = error?.status ?? 0;
        const initError = initErrorOf(diag);
        const logPath = logPathOf(diag);
        return h(
          "div",
          {
            role: "alert",
            style: {
              border: "1px solid currentColor", borderLeftWidth: 4, borderRadius: 8,
              padding: "8px 10px", margin: "8px 0", background: S.soft, fontSize: 12, color: "var(--danger, #e05252)",
            },
          },
          h("div", { style: { fontWeight: 600 } }, STATUS_TEXT(status, diag)),
          h("div", { style: { color: "inherit", opacity: 0.85, marginTop: 2 } },
            h("code", null, `${error?.path || "/diag"} @ ${error?.base || apiBase || "?"}`),
            error?.message ? ` · ${error.message}` : "",
            error?.code ? ` · ${error.code}` : "",
          ),
          initError || logPath
            ? h("div", { style: { marginTop: 4, opacity: 0.9 } },
                initError ? h("div", null, `初始化错误：${initError}`) : null,
                logPath ? h("div", null, "日志：", h("code", null, logPath)) : null,
              )
            : null,
          Array.isArray(tried) && tried.length
            ? h("div", { style: { marginTop: 4, opacity: 0.75 } }, "已尝试：" + tried.map((x) => `${x.base} → ${x.status || "网络错误"}`).join("；"))
            : null,
          onRetry ? h(Btn, { onClick: onRetry, style: { marginTop: 6 } }, T.retry) : null,
        );
      }

      // ── 数据层 ─────────────────────────────────────────────────────────────
      function usePanel() {
        const [phase, setPhase] = React.useState("loading");
        const [stats, setStats] = React.useState(null);
        const [diag, setDiag] = React.useState(null);
        const [tried, setTried] = React.useState([]);
        const [base, setBase] = React.useState("");
        const [error, setError] = React.useState(null);
        // T1（错误归因）：失败时额外拿到的 /diag 数据（initError / logPath），拿不到为 null
        const [failedDiag, setFailedDiag] = React.useState(null);

        const load = React.useCallback(async (force) => {
          if (force) resetProbe();
          setPhase("loading");
          setError(null);
          setFailedDiag(null);
          const pr = await probe();
          setTried(pr.tried);
          setBase(pr.base);
          setDiag(pr.diag || null);
          if (!pr.ok) {
            const first = (pr.tried && pr.tried[0]) || {};
            setError(new ApiError(first.error || "无法连接记忆库接口", { status: first.status || 0, path: "/diag", base: pr.base }));
            setFailedDiag(await fetchDiagFallback(pr.base || apiBase));
            setPhase("error");
            return;
          }
          try {
            const s = await call("/stats");
            setStats(s);
            setPhase("ready");
          } catch (err) {
            setError(err);
            setFailedDiag(await fetchDiagFallback(apiBase));
            setPhase("error");
          }
        }, []);

        React.useEffect(() => {
          let alive = true;
          (async () => {
            await load(false);
            if (!alive) return;
          })();
          return () => {
            alive = false;
          };
        }, [load]);

        return { phase, stats, diag, failedDiag, tried, base, error, reload: () => load(true) };
      }

      /** 侧边栏只要两个计数，单独轻量拉一次。 */
      function useCounts() {
        const [counts, setCounts] = React.useState(null);
        React.useEffect(() => {
          let alive = true;
          (async () => {
            try {
              const pr = await probe();
              if (!pr.ok) return;
              const s = await call("/stats");
              if (alive) setCounts(s?.counts || {});
            } catch {
              /* 侧边栏静默失败，title 里会提示 */
            }
          })();
          return () => {
            alive = false;
          };
        }, []);
        return counts;
      }

      // ── 概览 ───────────────────────────────────────────────────────────────
      /** 2026-12-09（面板接线）：场景/线示例判定 + 注入总预算（只读，失败静默降级）。 */
      function SceneLine() {
        const [units, setUnits] = React.useState(null);
        const [cfg, setCfg] = React.useState(null);
        React.useEffect(() => {
          let alive = true;
          (async () => {
            const [u, c] = await Promise.allSettled([call("/units"), call("/config")]);
            if (!alive) return;
            if (u.status === "fulfilled") setUnits(u.value);
            else setUnits({ reason: String(u.reason?.message || u.reason || "读取失败") });
            if (c.status === "fulfilled") setCfg(c.value?.config || null);
          })();
          return () => {
            alive = false;
          };
        }, []);
        return h(Card, null,
          h("div", { style: { ...S.row, justifyContent: "space-between" } },
            h("strong", null, "场景/线（示例判定）"),
            h(Dim, null, `注入预算 ≤${n(cfg?.inject?.maxChars ?? 900)} 字`),
          ),
          units?.reason
            ? h(Dim, null, `读不到线索引：${units.reason}`)
            : h("div", { style: { ...S.row, marginTop: 6, fontSize: 12 } },
                h("span", null, `示例「${units?.sample?.query || "继续学 CSP"}」→ ${units?.sample?.scene || "—"}`),
                h("span", { style: S.dim }, "·"),
                h("span", null, `线 ${units?.sample?.unit || "未命中"}`),
              ),
        );
      }

      function Overview(props) {
        const { p, onGoto } = props || {};
        const s = p.stats || {};
        const c = s.counts || {};
        const subj = Array.isArray(s.subjects) ? s.subjects : [];
        const modes = s.modes && typeof s.modes === "object" ? Object.entries(s.modes).map(([k, v]) => ({ mode: MODE_LABEL[k] || k, count: v })) : [];
        // T1（状态可见）：注入配额，服务端 /stats 的 injectQuota 来自 session_state（最近活跃会话）
        const q = s.injectQuota && typeof s.injectQuota === "object" ? s.injectQuota : null;
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 12 } },
          h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } },
            h(Stat, { label: "活跃记忆", value: n(c.active ?? 0) }),
            h(Stat, { label: "待审（审批队列）", value: n(c.pending ?? 0) }),
            h(Stat, { label: "暂存（staged）", value: n(p.diag?.counts?.staged ?? 0) }),
            h(Stat, { label: "归档", value: n(c.archived ?? 0) }),
            h(Stat, { label: "关联边", value: n(c.links ?? 0) }),
            h(Stat, { label: "向量", value: n(c.vectors ?? 0) }),
            h(Stat, { label: "回收站", value: n(c.trash ?? 0) }),
          ),
          h(Card, null,
            h("div", { style: { ...S.row, justifyContent: "space-between" } },
              h("strong", null, "注入配额"),
              q ? h(Dim, null, q.remaining == null ? "本轮不限次数" : `剩余 ${n(q.remaining)} 次`) : null,
            ),
            q
              ? h("div", null,
                  h(Meter, { value: Number(q.used) || 0, max: Number(q.cap) || 0, tone: q.remaining === 0 ? "var(--danger,#e05252)" : "var(--accent,#4c8dff)" }),
                  h("div", { style: { ...S.row, marginTop: 6, fontSize: 12 } },
                    h("span", { style: q.remaining === 0 ? S.danger : S.ok }, `已注入 ${n(q.used)}/${n(q.cap)} 条（窗口 ${n(q.window)} 轮）`),
                    h("span", { style: S.dim }, "·"),
                    h(Dim, null, `计数会话：${q.session || "—"} · 第 ${n(q.turn)} 轮`),
                  ),
                )
              : h(Dim, null, "还没有注入记录：session_state 为空，配额从当前会话开始累计"),
          ),
          h(SceneLine, null),
          h(Card, null,
            h("div", { style: { ...S.row, justifyContent: "space-between" } },
              h("strong", null, "通道"),
              h(Dim, null, `向量模型：${s.embedder?.ready ? `就绪 ${s.embedder.dim || ""} 维` : "未就绪 / 降级为纯 FTS"}`),
            ),
            h("div", { style: { ...S.row, marginTop: 6, fontSize: 12 } },
              h("span", { style: s.embedder?.ready ? S.ok : S.danger }, `向量 ${s.embedder?.ready ? "可用" : "不可用"}`),
              h("span", { style: S.dim }, "·"),
              h("span", null, `FTS ${p.diag?.channels?.fts === undefined ? "未知" : p.diag.channels.fts ? "可用" : "不可用"}`),
              h("span", { style: S.dim }, "·"),
              h("span", null, `注入闸门：${s.gate || "—"}`),
            ),
          ),
          h(Card, null,
            h("div", { style: { ...S.row, justifyContent: "space-between" } },
              h("strong", null, "预算与 Key"),
              s.security?.apiKeyConfigured
                ? h(Dim, null, "Key 已配置（环境变量）")
                : onGoto
                  ? h(Btn, { onClick: () => onGoto("config"), style: { padding: "2px 8px" } }, "去配置 Key →")
                  : h(Dim, null, "Key 未配置"),
            ),
            h("div", { style: { ...S.row, marginTop: 6, fontSize: 12 } },
              h("span", null, s.budget ? `本月 ¥${Number(s.budget.used || 0).toFixed(3)} / ¥${Number(s.budget.limit || 0).toFixed(0)}` : "预算未知"),
              h("span", { style: S.dim }, "·"),
              h("span", null, s.security?.plaintextKey ? "旧明文 Key 仍在" : "无明文 Key"),
              h("span", { style: S.dim }, "·"),
              h("span", null, s.security?.apiTokenEnabled ? "API token 已启用" : "API token 未启用"),
            ),
            s.budget ? h(Meter, { value: Number(s.budget.used) || 0, max: Number(s.budget.limit) || 0, tone: "var(--success,#3aa675)" }) : null,
          ),
          h(Card, null, h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "主语分布（Top 10）"),
            h(Bars, { items: subj, labelKey: "subject", valueKey: "count", empty: "还没有主语统计" })),
          h(Card, null, h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "类型分布"),
            h(Bars, { items: modes, labelKey: "mode", valueKey: "count", empty: "还没有类型统计" })),
        );
      }

      // ── 浏览 ───────────────────────────────────────────────────────────────
      function Browse(props) {
        const { p } = props || {};
        const [mode, setMode] = React.useState("facts");
        const [query, setQuery] = React.useState("");
        const [subject, setSubject] = React.useState("");
        const [filters, setFilters] = React.useState({ query: "", subject: "" });
        const [offset, setOffset] = React.useState(0);
        const [limit, setLimit] = React.useState(20);
        const [phase, setPhase] = React.useState("loading");
        const [res, setRes] = React.useState(null);
        const [err, setErr] = React.useState(null);
        const [openId, setOpenId] = React.useState(null);
        const [notice, setNotice] = React.useState("");

        const load = React.useCallback(async () => {
          setPhase("loading");
          setErr(null);
          try {
            const r = await call("/browse", "POST", {
              mode, query: filters.query, subject: filters.subject, limit, offset,
            });
            setRes(r);
            setPhase("ready");
          } catch (error) {
            setErr(error);
            setPhase("error");
          }
        }, [mode, filters, limit, offset]);

        React.useEffect(() => {
          load();
        }, [load]);

        const apply = () => {
          setOffset(0);
          setFilters({ query: query.trim(), subject: subject.trim() });
        };
        const act = async (path, id) => {
          setNotice("");
          try {
            await call(path, "POST", { id });
            setNotice("已提交：" + path);
            await load();
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };
        const pin = async (row) => {
          try {
            await call("/pin", "POST", { id: row.id, pinned: !row.pinned });
            setNotice(row.pinned ? "已取消钉选" : "已钉选（进常驻卡）");
            await load();
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };
        // T1（staged 采纳）：单个采纳 —— store 侧把 stage 改回 active，下一轮即可被注入
        const approveStage = async (row) => {
          setNotice("");
          try {
            await call("/staged-approve", "POST", { id: row.id });
            setNotice("已采纳（进注入池）· " + (row.short_id || String(row.id).slice(-6)));
            await load();
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };
        // T1：一键采纳全部高置信（confidence ≥ 0.9）
        const approveAllHigh = async () => {
          if (!window.confirm("采纳全部置信度 ≥ 0.9 的暂存条？它们会立刻进入注入池。")) return;
          setNotice("");
          try {
            const r = await call("/staged-approve-high", "POST", { minConfidence: 0.9 });
            setNotice(`已采纳 ${n(r?.updated ?? 0)} 条高置信暂存`);
            await load();
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };

        const rows = Array.isArray(res?.rows) ? res.rows : [];
        const total = Number(res?.total || 0);
        const subjects = Array.isArray(p?.stats?.subjects) ? p.stats.subjects : [];
        const isErrorMode = mode === "error";
        const isTrash = mode === "trash";

        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 8 } },
          h("div", { style: S.row },
            h("input", {
              style: { ...S.input, flex: "1 1 180px" }, placeholder: "关键词：内容 / 主语 / 谓词",
              value: query, onChange: (e) => setQuery(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") apply(); },
            }),
            h("select", { style: S.input, value: mode, onChange: (e) => { setMode(e.target.value); setOffset(0); } },
              MODE_KEYS.map((k) => h("option", { key: k, value: k }, `${MODE_LABEL[k]}`))),
            subjects.length
              ? h("select", { style: S.input, value: subject, onChange: (e) => { setSubject(e.target.value); setOffset(0); setFilters((f) => ({ ...f, subject: e.target.value })); } },
                  h("option", { value: "" }, "全部主语"),
                  subjects.map((s) => h("option", { key: s.subject, value: s.subject }, `${s.subject}（${s.count}）`)))
              : h("input", { style: S.input, placeholder: "主语过滤", value: subject, onChange: (e) => setSubject(e.target.value) }),
            h(Btn, { onClick: apply }, T.search),
            h(Btn, { onClick: () => load() }, T.refresh),
            mode === "staged" ? h(Btn, { onClick: () => void approveAllHigh() }, "采纳全部高置信") : null,
          ),
          notice ? h(Dim, null, notice) : null,
          h(StateBlock, { phase, error: err, onRetry: load },
            h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
              h("div", { style: { ...S.row, justifyContent: "space-between" } },
                h(Dim, null, `共 ${n(total)} 条 · 第 ${total ? Math.floor(offset / limit) + 1 : 0} / ${Math.max(1, Math.ceil(total / limit))} 页`),
                h(Dim, null, `模式：${MODE_LABEL[mode] || mode}`),
              ),
              rows.length === 0 ? h("div", { style: { ...S.dim, padding: 16 } }, T.empty) : null,
              rows.map((row) => {
                const key = String(row.id);
                const expanded = openId === key;
                const title = isErrorMode ? String(row.cmd || "—") : String(row.value || "—");
                const sub = isErrorMode
                  ? String(row.symptom || "").slice(0, 120)
                  : `${row.subject || "—"} · ${row.predicate || "—"}`;
                return h(
                  "div",
                  { key, style: { ...S.card, padding: "8px 10px" } },
                  h("div", { style: { ...S.row, cursor: "pointer", justifyContent: "space-between" }, onClick: () => setOpenId(expanded ? null : key) },
                    h("div", { style: { flex: "1 1 240px", minWidth: 0 } },
                      h("div", { style: { fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: expanded ? "normal" : "nowrap" } }, title),
                      h(Dim, null, `${isErrorMode ? "" : row.short_id || String(row.id).slice(-6) + " · "}${sub}${row.pinned ? " · 📌" : ""}${row.stage === "staged" ? " · 暂存" : ""}${row.status === "deleted" || row.deleted_at ? " · 已删除" : ""}`),
                    ),
                    h(Dim, null, expanded ? T.close : T.detail),
                  ),
                  expanded
                    ? h("div", { style: { marginTop: 8, borderTop: S.line, paddingTop: 8, fontSize: 12 } },
                        isErrorMode
                          ? h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                              h("div", null, `现象：${row.symptom || "—"}`),
                              h("div", null, `根因：${row.root_cause || "—"}`),
                              h("div", null, `解法位置：${row.where_solution || "—"}`),
                              h("div", null, `教训：${row.lesson || "—"}`),
                              h(Dim, null, `命中 ${row.hits ?? 0} 次 · ${row.status || ""} · ${row.updated_at || ""}`))
                          : h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
                              h("div", null, `类型：${row.mtype || "fact"} · 层：${row.layer || "atomic"} · 置信度：${row.confidence ?? "—"}`),
                              h("div", null, `来源：${row.source_type || "—"} · 作用域：${row.scope || "global"}`),
                              h("div", null, `标签：${row.tags || "[]"}`),
                              h("div", null, `创建：${row.created_at || "—"} · 更新：${row.updated_at || "—"} · 访问 ${row.access_count ?? 0} 次`),
                              row.deleted_at
                                ? h("div", { style: S.danger }, `删除于：${new Date(Number(row.deleted_at)).toLocaleString("zh-CN")}`)
                                : null,
                              h("div", null, `ID：${row.id}`),
                            ),
                        h("div", { style: { ...S.row, marginTop: 8 } },
                          !isErrorMode && row.stage === "staged" && h(Btn, { onClick: () => void approveStage(row) }, "采纳"),
                          !isErrorMode && h(Btn, { onClick: () => void pin(row) }, row.pinned ? "取消钉选" : "钉选"),
                          !isErrorMode && !isTrash && row.status !== "deleted" && h(Btn, { danger: true, onClick: () => { if (window.confirm("软删除这条记忆？可在回收站恢复。")) void act("/delete", row.id); } }, "软删"),
                          !isErrorMode && ((row.status && row.status !== "active") || row.deleted_at) && h(Btn, { onClick: () => void act("/restore", row.id) }, "恢复"),
                        ))
                    : null,
                );
              }),
              h("div", { style: { ...S.row, justifyContent: "space-between", marginTop: 4 } },
                h(Btn, { disabled: offset <= 0, onClick: () => setOffset(Math.max(0, offset - limit)) }, T.prev),
                h("select", { style: S.input, value: limit, onChange: (e) => { setLimit(Number(e.target.value)); setOffset(0); } },
                  [20, 50, 100].map((v) => h("option", { key: v, value: v }, `${v} 条/页`))),
                h(Btn, { disabled: offset + limit >= total, onClick: () => setOffset(offset + limit) }, T.next),
              ),
            ),
          ),
        );
      }

      // ── 审批 ───────────────────────────────────────────────────────────────
      function Review() {
        const [phase, setPhase] = React.useState("loading");
        const [rows, setRows] = React.useState([]);
        const [err, setErr] = React.useState(null);
        const [notice, setNotice] = React.useState("");
        const [showLow, setShowLow] = React.useState(false);

        const load = React.useCallback(async () => {
          setPhase("loading");
          setErr(null);
          try {
            const r = await call("/pending");
            setRows(Array.isArray(r) ? r : []);
            setPhase("ready");
          } catch (error) {
            setErr(error);
            setPhase("error");
          }
        }, []);

        React.useEffect(() => {
          load();
        }, [load]);

        const decide = async (row, action) => {
          try {
            await call(action === "approve" ? "/approve" : "/reject", "POST", { id: row.id });
            const who = row.candidate?.subject || row.subject || row.id;
            setNotice(`${action === "approve" ? "已通过" : "已驳回"} · ${who}`);
            await load();
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };

        const whenOf = (row) => {
          const t = Number(row.created_at);
          return Number.isFinite(t) && t > 1e11 ? new Date(t).toLocaleString() : String(row.created_at || "");
        };

        const suspicionOf = (row, cand) =>
          String(cand.predicate ?? "") === "replay_suspicion" || row.reason === "replay_suspicion";

        // /pending 现在带 target_subject：目标是助手事实的重放疑点属于噪音，
        // 折叠成一行计数（上报不丢），其余条目照常平铺。目标缺失/悬空保持平铺，不被静默隐藏。
        const primary = [];
        const folded = [];
        for (const row of rows) {
          const cand = row.candidate && typeof row.candidate === "object" ? row.candidate : row;
          if (suspicionOf(row, cand) && String(row.target_subject || "") === "assistant") folded.push(row);
          else primary.push(row);
        }

        const renderRow = (row) => {
          const cand = row.candidate && typeof row.candidate === "object" ? row.candidate : row;
          const text = cand.value ?? row.value ?? "—";
          const sub = `${cand.subject || "—"} · ${cand.predicate || "—"}`;
          const reason = row.reason || "conflict";
          const suspicion = suspicionOf(row, cand);
          const target = row.memory_id
            ? ` → 目标 ${String(row.memory_id).slice(-6)}${row.target_subject ? `（${row.target_subject}）` : ""}`
            : "";
          return h("div", { key: String(row.id), style: S.card },
            h("div", { style: { fontSize: 13 } }, String(text)),
            h(Dim, null, `${sub} · ${reason}${target} · ${whenOf(row)} · ${String(row.id).slice(-6)}`),
            suspicion
              ? h("div", { style: { ...S.dim, marginTop: 4 } }, "疑点不是事实：只能驳回，或直接修订目标记忆。")
              : null,
            h("div", { style: { ...S.row, marginTop: 6 } },
              suspicion ? null : h(Btn, { onClick: () => void decide(row, "approve") }, "通过"),
              h(Btn, { danger: true, onClick: () => void decide(row, "reject") }, "驳回"),
            ),
          );
        };

        return h(StateBlock, { phase, error: err, onRetry: load },
          h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
            notice ? h(Dim, null, notice) : null,
            rows.length === 0 ? h("div", { style: { ...S.dim, padding: 16 } }, "没有待审条目") : null,
            primary.map(renderRow),
            folded.length > 0
              ? h("div", { style: { ...S.card, display: "flex", alignItems: "center", gap: 8 } },
                  h(Dim, null, `助手侧疑点 · ${folded.length} 条（默认折叠，仍计入待审）`),
                  h(Btn, { onClick: () => setShowLow((v) => !v) }, showLow ? "收起" : "展开"),
                )
              : null,
            showLow ? folded.map(renderRow) : null,
          ),
        );
      }

      // ── 维护 ───────────────────────────────────────────────────────────────
      const MAINT_ACTIONS = [
        { key: "rebuild-dry", label: "重建索引（预览）", confirm: "", warn: "只读：返回索引统计，不写库" },
        { key: "decay-dry", label: "遗忘扫描（预览）", confirm: "", warn: "dry-run：只返回将受影响的条数，不改权重" },
        { key: "rebuild", label: "重建索引（全量）", confirm: "重建记忆库索引？可能耗时数分钟。", warn: "调用 store.reconcile()：重建 FTS/向量/关联" },
        { key: "decay", label: "遗忘扫描（直接生效）", confirm: "执行遗忘扫描？会直接修改记忆权重/归档，无法撤销。", warn: "直接改权重/归档，无法撤销" },
        { key: "cleantrash", label: "清理回收站（30 天前）", confirm: "清理回收站里 30 天前的内容？不可恢复。", warn: "" },
      ];

      function Maintenance() {
        const [out, setOut] = React.useState("");
        const [busy, setBusy] = React.useState("");
        // 2026-12-09（面板接线）：三块卡片分别读 /units、/sleep、/archived，任一失败不影响其它两块
        const [units, setUnits] = React.useState(null);
        const [sleepInfo, setSleepInfo] = React.useState(null);
        const [arch, setArch] = React.useState(null);
        const [sel, setSel] = React.useState([]);
        const [notice, setNotice] = React.useState("");
        const loadPanels = React.useCallback(async () => {
          const [u, s, a] = await Promise.allSettled([call("/units"), call("/sleep"), call("/archived?limit=50")]);
          const errText = (r) => String(r.reason?.message || r.reason || "读取失败");
          setUnits(u.status === "fulfilled" ? u.value : { reason: errText(u) });
          setSleepInfo(s.status === "fulfilled" ? s.value : { ok: false, error: errText(s) });
          setArch(a.status === "fulfilled" ? a.value : { ok: false, error: errText(a) });
        }, []);
        React.useEffect(() => {
          loadPanels();
        }, [loadPanels]);
        const run = async (action, confirmText) => {
          if (confirmText && !window.confirm(confirmText)) return;
          setBusy(action);
          setOut("");
          try {
            const r = await call("/maintenance", "POST", { action });
            setOut(JSON.stringify(r, null, 2));
          } catch (error) {
            setOut("失败：" + (error?.message || error));
          } finally {
            setBusy("");
          }
        };
        const exportTo = async () => {
          setBusy("export");
          setOut("");
          try {
            const picked = await call("/dialog/export", "POST", { name: `memory-${new Date().toISOString().slice(0, 10)}.jsonl` });
            if (!picked?.ok) {
              if (picked?.code !== "CANCELLED") setOut("选择导出位置失败：" + (picked?.code || "未知"));
              return;
            }
            const r = await call("/export", "POST", { path: picked.path });
            setOut(`已导出 ${r?.count ?? 0} 条到 ${r?.path || picked.path}`);
          } catch (error) {
            setOut("失败：" + (error?.message || error));
          } finally {
            setBusy("");
          }
        };
        const toggle = (id) =>
          setSel((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
        const restoreSel = async () => {
          const ids = [...sel];
          if (!ids.length) return;
          setBusy("restore-archived");
          setNotice("");
          try {
            const r = await call("/restore-archived", "POST", { ids });
            setNotice(`已恢复 ${r?.restored ?? 0} 条归档事实`);
            setSel([]);
            await loadPanels();
          } catch (error) {
            setNotice("恢复失败：" + (error?.message || error));
          } finally {
            setBusy("");
          }
        };
        const sceneRows = units?.scenes && typeof units.scenes === "object" ? Object.entries(units.scenes) : [];
        const active = Array.isArray(units?.units) ? units.units.filter((u) => u.status === "active") : [];
        const jobs = Array.isArray(sleepInfo?.jobs) ? sleepInfo.jobs : [];
        const archived = Array.isArray(arch?.items) ? arch.items : [];
        const cardStyle = { minWidth: 0, height: "100%", display: "flex", flexDirection: "column", wordBreak: "break-word" };
        const listStyle = { overflow: "auto", maxHeight: 230, paddingRight: 2 };
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
          h("div", { style: { ...S.row } },
            MAINT_ACTIONS.map((a) => h(Btn, { key: a.key, disabled: Boolean(busy), onClick: () => void run(a.key, a.confirm) },
              busy === a.key ? "执行中…" : a.label)),
            h(Btn, { disabled: Boolean(busy), onClick: () => void exportTo() }, busy === "export" ? "导出中…" : "导出全部事实"),
          ),
          h("div", { style: { display: "flex", flexDirection: "column", gap: 2 } },
            MAINT_ACTIONS.filter((a) => a.warn).map((a) => h(Dim, { key: a.key }, `· ${a.label}：${a.warn}`)),
          ),
          // 三卡等高：grid 默认 stretch，卡片自身撑满整行
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))", gap: 10, alignItems: "stretch" } },
            h(Card, { style: cardStyle },
              h("div", { style: { ...S.row, justifyContent: "space-between" } },
                h("strong", null, "场景与线"),
                h(Dim, null, units?.reason ? "不可用" : `${active.length} 条活跃线`),
              ),
              units === null
                ? h(Dim, null, T.loading)
                : units?.reason
                  ? h(Dim, null, `读不到：${units.reason}`)
                  : h("div", { style: { ...listStyle, marginTop: 4 } },
                      h("div", { style: { fontSize: 11.5, marginBottom: 4 } },
                        `示例「${units.sample?.query || "继续学 CSP"}」→ ${units.sample?.scene || "—"} / ${units.sample?.unit || "未命中线"}`),
                      sceneRows.length
                        ? sceneRows.map(([name, row]) =>
                            h("div", { key: name, style: { display: "flex", justifyContent: "space-between", gap: 6, fontSize: 11.5, lineHeight: 1.7, borderTop: S.line } },
                              h("span", null, name),
                              h(Dim, null, `relMin ${row?.relMin ?? "—"} · 预算 ${row?.budget ?? "—"} 字`),
                            ))
                        : h(Dim, null, T.empty),
                      h("div", { style: { fontWeight: 600, fontSize: 12, margin: "8px 0 2px" } }, "活跃线"),
                      active.length
                        ? active.map((u) =>
                            h("div", { key: u.slug, style: { borderTop: S.line, padding: "4px 0", fontSize: 11.5 } },
                              h("div", { style: { fontWeight: 600 } }, u.slug),
                              h("div", null, `阶段：${u.current_stage || "—"}`),
                              h("div", null, `下一步：${u.next_step || "—"}`),
                              h(Dim, null, `最近进度：${u.last_progress_at || "—"}`),
                            ))
                        : h(Dim, null, "没有活跃线"),
                    ),
            ),
            h(Card, { style: cardStyle },
              h("div", { style: { ...S.row, justifyContent: "space-between" } },
                h("strong", null, "睡眠"),
                h(Dim, null, `补跑 ${n(sleepInfo?.catchUpHours ?? 0)} 小时`),
              ),
              sleepInfo === null
                ? h(Dim, null, T.loading)
                : sleepInfo?.ok === false
                  ? h(Dim, null, `读不到：${sleepInfo.error || sleepInfo.reason || "未知错误"}`)
                  : h("div", { style: { ...listStyle, marginTop: 4 } },
                      h("div", { style: { fontSize: 11.5, marginBottom: 4 } }, `上次成功：${fmtTime(sleepInfo.lastOk)}`),
                      jobs.length
                        ? jobs.map((job) =>
                            h("div", { key: job.id || job.key, style: { borderTop: S.line, padding: "4px 0", fontSize: 11.5 } },
                              h("div", { style: { display: "flex", justifyContent: "space-between", gap: 6 } },
                                h("span", { style: { fontWeight: 600 } }, String(job.key || "").split(":").slice(1).join(":") || job.key || "—"),
                                h("span", { style: job.status === "ok" ? S.ok : job.status === "failed" ? S.danger : S.dim }, job.status || "—"),
                              ),
                              h(Dim, null, `${fmtTime(job.updated_at)} · attempts ${job.attempts ?? 0}`),
                            ))
                        : h(Dim, null, "还没有睡眠作业"),
                    ),
            ),
            h(Card, { style: cardStyle },
              h("div", { style: { ...S.row, justifyContent: "space-between" } },
                h("strong", null, "归档管理"),
                h(Dim, null, arch?.ok === false ? "不可用" : `共 ${n(arch?.total ?? 0)} 条`),
              ),
              arch === null
                ? h(Dim, null, T.loading)
                : arch?.ok === false
                  ? h(Dim, null, `读不到：${arch.error || arch.reason || "未知错误"}`)
                  : h("div", { style: { ...listStyle, marginTop: 4 } },
                      archived.length
                        ? archived.map((item) =>
                            h("label", { key: item.id, style: { display: "flex", gap: 6, alignItems: "flex-start", borderTop: S.line, padding: "4px 0", fontSize: 11.5, cursor: "pointer" } },
                              h("input", {
                                type: "checkbox",
                                checked: sel.includes(item.id),
                                onChange: () => toggle(item.id),
                                style: { accentColor: "var(--accent,#4c8dff)", marginTop: 2 },
                              }),
                              h("span", { style: { flex: 1, minWidth: 0 } },
                                h("span", { style: { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, String(item.value || "").slice(0, 80)),
                                h("span", { style: { ...S.dim, fontSize: 10.5 } }, `${item.subject || "—"} / ${item.predicate || "—"} · ${item.created_at || ""}`),
                              ),
                            ))
                        : h(Dim, null, "没有归档事实"),
                      h("div", { style: { ...S.row, marginTop: 8 } },
                        h(Btn, { disabled: !sel.length || busy === "restore-archived", onClick: () => void restoreSel() },
                          busy === "restore-archived" ? "恢复中…" : `恢复选中${sel.length ? `（${sel.length}）` : ""}`),
                        h(Dim, null, "每批 ≤50 条"),
                      ),
                    ),
            ),
          ),
          notice ? h(Dim, null, notice) : null,
          out ? h("pre", { style: { ...S.card, fontSize: 11, whiteSpace: "pre-wrap", margin: 0, maxHeight: 320, overflow: "auto" } }, out) : null,
        );
      }

      // ── 配置 ───────────────────────────────────────────────────────────────
      function isSecretField(field) {
        return /key|token|secret|password/i.test(String(field?.key || ""));
      }

      /** GET /config 回传的密钥是掩码（sk-…abcd / *** / ••••），不能当作新值写回。 */
      function looksMasked(value) {
        const s = typeof value === "string" ? value : "";
        return s !== "" && (s.includes("…") || s.includes("***") || s.includes("••"));
      }

      function ConfigTab() {
        const [phase, setPhase] = React.useState("loading");
        const [err, setErr] = React.useState(null);
        const [schema, setSchema] = React.useState([]);
        const [draft, setDraft] = React.useState({});
        const [notice, setNotice] = React.useState("");
        const [security, setSecurity] = React.useState(null);
        const [keyReady, setKeyReady] = React.useState(false);

        const load = React.useCallback(async () => {
          setPhase("loading");
          setErr(null);
          try {
            const r = await call("/config");
            setSchema(Array.isArray(r?.schema) ? r.schema : []);
            setDraft(r?.config || {});
            setSecurity(r?.security || null);
            setKeyReady(Boolean(r?.security?.apiKeyConfigured));
            setPhase("ready");
          } catch (error) {
            setErr(error);
            setPhase("error");
          }
        }, []);

        React.useEffect(() => {
          load();
        }, [load]);

        const groups = [];
        for (const f of schema) {
          const g = groups.find((x) => x.name === (f.group || "其它"));
          if (g) g.items.push(f);
          else groups.push({ name: f.group || "其它", items: [f] });
        }

        const pick = async (field) => {
          try {
            const picked = await call("/dialog/dir", "POST");
            if (picked?.ok && picked.path) setDraft((d) => setPath({ ...d }, field.key, picked.path));
            else if (picked?.code && picked.code !== "CANCELLED") setNotice("选择目录失败：" + picked.code);
          } catch (error) {
            if (error?.code === "CANCELLED") return; // 用户取消，不算失败
            setNotice("失败：" + (error?.message || error));
          }
        };

        const openEnv = async () => {
          try {
            const r = await call("/open-env", "POST");
            if (!r?.ok) {
              setNotice("打开失败：" + (r?.code || r?.message || "未知"));
              return;
            }
            setNotice("已打开「环境变量」窗口：上半部分用户变量 → 新建 → 变量名 DSH_MEMORY_API_KEY → 变量值粘贴 Key → 确定，然后完全退出并重启 DSH。");
          } catch (error) {
            setNotice("打开失败：" + (error?.message || error));
          }
        };

        const save = async () => {
          setNotice(T.saving);
          const patch = {};
          for (const f of schema) {
            const v = getPath(draft, f.key);
            if (v === undefined) continue;
            // 密钥字段仍是服务端下发的掩码占位符 → 不发送，交给服务端保留旧值
            if (isSecretField(f) && looksMasked(v)) continue;
            setPath(patch, f.key, v);
          }
          try {
            const r = await call("/config", "POST", patch);
            setDraft(r?.config || draft);
            setNotice(T.saved + (r?.plaintextKeyWritten ? "；Key 已写入 config.json（明文，0600）" : "") + "。" + (r?.restartRequired ? T.restart : ""));
          } catch (error) {
            setNotice("失败：" + (error?.message || error));
          }
        };

        return h(StateBlock, { phase, error: err, onRetry: load },
          h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
            h(Dim, null, "改动保存后生效；每个字段下方灰字是说明。API Key 可直接在下面填，保存后写进 config.json（0600）；环境变量 DSH_MEMORY_API_KEY 优先。"),
            security
              ? h(Card, null,
                  h("div", { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, "安全与 Key"),
                  h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
                    h("div", { style: S.row },
                      h("span", { style: { ...(keyReady ? S.ok : S.danger), fontSize: 12 } }, keyReady ? "Key 已配置" : "Key 未配置"),
                      security?.plaintextKey ? h("span", { style: { ...S.danger, fontSize: 12 } }, "· 配置文件里有明文 Key") : null,
                    ),
                    h(Dim, null, "推荐把 Key 放 Windows 环境变量（DSH 启动时读取）："),
                    h("div", { style: S.row },
                      h(Btn, { onClick: () => void openEnv() }, "打开环境变量设置"),
                      h(Dim, null, "点开后：新建 → 变量名 DSH_MEMORY_API_KEY → 粘贴 Key → 确定 → 重启 DSH"),
                    ),
                    h(Dim, null, "或者把这一行复制到 PowerShell 里运行（需要会开终端，不熟就用上面的按钮）："),
                    h(CopyCmd, { text: `setx ${getPath(draft, "extractor.apiKeyEnv") || "DSH_MEMORY_API_KEY"} "sk-..."` }),
                    h(Dim, null, security.apiTokenEnabled ? "API token：已启用；无 Origin 调用需 x-dsh-memory-token。" : "API token：未启用。"),
                  ),
                )
              : null,
            groups.map((g) => h(Card, { key: g.name },
              h("div", { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, g.name),
              h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
                g.items.map((f) => {
                  const value = getPath(draft, f.key);
                  const secret = isSecretField(f);
                  const masked = secret && looksMasked(value);
                  const envName = getPath(draft, "extractor.apiKeyEnv") || "DSH_MEMORY_API_KEY";
                  return h("div", { key: f.key, style: { display: "flex", alignItems: "flex-start", gap: 10, flexWrap: "wrap" } },
                    h("label", { title: f.desc || "", style: { width: 200, flex: "0 0 200px", fontSize: 12, opacity: 0.85, paddingTop: 4 } }, f.label || f.key),
                    f.key === "extractor.apiKey"
                      ? h("div", { style: { flex: "1 1 260px", display: "flex", flexDirection: "column", gap: 4 } },
                          h("div", { style: { ...S.row, flexWrap: "nowrap" } },
                            h("input", {
                              type: "password",
                              style: { ...S.input, flex: "1 1 200px", minWidth: 0 },
                              value: masked ? "" : value ?? "",
                              placeholder: masked ? value : "sk-... 直接粘贴，保存后生效",
                              onChange: (e) => setDraft((d) => setPath({ ...d }, f.key, e.target.value)),
                            }),
                            masked ? h("span", { style: { ...S.ok, fontSize: 12 } }, "已存 Key") : null,
                          ),
                          h("div", { style: { ...S.row, gap: 6, fontSize: 11 } },
                            h("span", { style: S.dim }, keyReady ? "当前生效：环境变量优先，其次 config.json" : "未配置（也可以点上方「打开环境变量设置」用环境变量）"),
                            masked ? h(Btn, { danger: true, style: { padding: "1px 8px", fontSize: 11 }, onClick: () => setDraft((d) => setPath({ ...d }, f.key, "")) }, "清空已存 Key") : null,
                          ),
                          h("span", { style: { ...S.dim, fontSize: 11 } }, "填在这里 = 明文存 config.json（0600）；不填就走环境变量。"),
                        )
                      : f.type === "bool" || f.type === "boolStr"
                        ? h("label", { style: { ...S.row, gap: 6, cursor: "pointer", flex: "1 1 220px", paddingTop: 2 } },
                            h("input", {
                              type: "checkbox",
                              checked: f.type === "boolStr" ? String(value ?? "on") !== "off" : Boolean(value),
                              style: { accentColor: "var(--accent,#4c8dff)" },
                              onChange: (e) =>
                                setDraft((d) =>
                                  setPath({ ...d }, f.key, f.type === "boolStr" ? (e.target.checked ? "on" : "off") : e.target.checked),
                                ),
                            }),
                            h("span", { style: { fontSize: 12, opacity: 0.75 } },
                              f.type === "boolStr" ? (String(value) === "off" ? "关" : "开") : value ? "开" : "关"),
                          )
                        : h("div", { style: { flex: "1 1 260px", display: "flex", flexDirection: "column", gap: 3 } },
                            h("input", {
                              type: f.type === "number" ? "number" : "text",
                              step: f.type === "number" ? "any" : undefined,
                              style: { ...S.input, width: "100%", minWidth: 0 },
                              value: masked ? "" : value ?? "",
                              placeholder: masked ? value : f.desc || "",
                              onChange: (e) => setDraft((d) => setPath({ ...d }, f.key, e.target.value)),
                            }),
                            f.desc ? h("span", { style: { ...S.dim, fontSize: 11, lineHeight: 1.4 } }, f.desc) : null,
                          ),
                    f.type === "dir" ? h(Btn, { onClick: () => void pick(f) }, "选择…") : null,
                  );
                }),
              ),
            )),
            h("div", { style: S.row },
              h(Btn, { onClick: () => void save() }, T.save),
              h(Dim, null, notice || T.restart),
            ),
          ),
        );
      }

      // ── 日志 ───────────────────────────────────────────────────────────────
      function LogTab(props) {
        const { p } = props || {};
        const lines = Array.isArray(p?.diag?.logTail) ? p.diag.logTail : [];
        return h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
          h(Dim, null, `只读 · 来源 ${p?.base || apiBase}/diag · 最近 ${lines.length} 行`),
          lines.length
            ? h("pre", { style: { ...S.card, margin: 0, fontSize: 11.5, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", whiteSpace: "pre-wrap", maxHeight: 420, overflow: "auto" } }, lines.join("\n"))
            : h("div", { style: { ...S.dim, padding: 16 } }, "没有日志可显示（宿主日志文件尚未产生或为空）"),
        );
      }

      // ── 数据源 ─────────────────────────────────────────────────────────────
      // 2026-12-09：把「库里有啥、错在哪、沉淀了哪些套路、对外有哪些接口」摊成一页。
      const ENDPOINTS = [
        ["GET", "/stats", "总计数与注入配额"],
        ["GET", "/overview", "本页数据源汇总"],
        ["POST", "/list", "事实分页"],
        ["POST", "/browse", "按模式浏览"],
        ["POST", "/pin", "置顶 / 取消"],
        ["GET", "/pending", "待审队列"],
        ["POST", "/approve", "采纳待审"],
        ["POST", "/reject", "驳回待审"],
        ["POST", "/staged-approve", "采纳 staged 单条"],
        ["POST", "/staged-approve-high", "采纳高置信 staged"],
        ["POST", "/delete", "软删"],
        ["POST", "/restore", "恢复"],
        ["POST", "/maintenance", "衰减 / 重建 / 归档"],
        ["GET", "/config", "读配置"],
        ["POST", "/config", "存配置"],
        ["GET", "/diag", "挂载诊断"],
      ];

      function SourceTile(props) {
        const { s } = props || {};
        return h("div", { style: { ...S.card, padding: "8px 10px", minWidth: 132, flex: "1 1 132px" } },
          h("div", { style: { fontSize: 11, opacity: 0.7 } }, s.label),
          h("div", { style: { fontSize: 20, fontWeight: 650, fontVariantNumeric: "tabular-nums" } }, String(s.count ?? 0)),
          h("div", { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } }, s.desc),
        );
      }

      function SectionTitle(props) {
        return h("div", { style: { fontSize: 12, fontWeight: 650, opacity: 0.85, margin: "14px 0 6px" } }, props?.children);
      }

      function Sources() {
        const [data, setData] = React.useState(null);
        const [err, setErr] = React.useState("");
        const [busy, setBusy] = React.useState(false);
        const load = React.useCallback(async () => {
          setBusy(true);
          setErr("");
          try {
            const r = await call("/overview");
            setData(r?.data ?? r);
          } catch (e) {
            setErr(String(e?.message || e));
          } finally {
            setBusy(false);
          }
        }, []);
        React.useEffect(() => {
          load();
        }, [load]);

        if (err) return h("div", { style: { ...S.dim, padding: 16 } }, `读取失败：${err}`,
          h("div", { style: { marginTop: 8 } }, h(Btn, { onClick: load }, T.retry)));
        if (!data) return h("div", { style: { ...S.dim, padding: 16 } }, busy ? T.loading : T.empty);

        const sources = data.sources || [];
        const errors = data.errors || {};
        const skills = data.skills || {};
        const modes = data.modes || {};
        const subjects = data.subjects || [];

        return h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
          h("div", { style: { ...S.row, justifyContent: "space-between" } },
            h("div", { style: { ...S.dim } }, `根目录 ${data.root || ""}｜闸门 ${data.gate || ""}`),
            h(Btn, { onClick: load, disabled: busy }, busy ? T.loading : T.refresh)),

          h(SectionTitle, null, "一、数据源"),
          h("div", { style: { ...S.row, flexWrap: "wrap", gap: 8 } }, sources.map((s) => h(SourceTile, { key: s.key, s }))),

          h(SectionTitle, null, "二、错误台账（按 hits 排序）"),
          h("div", { style: { ...S.row, gap: 8, flexWrap: "wrap" } },
            h(SourceTile, { s: { label: "总计", count: errors.total, desc: "全部记录" } }),
            h(SourceTile, { s: { label: "已诊断", count: errors.diagnosed, desc: "有根因或教训" } }),
            h(SourceTile, { s: { label: "未诊断", count: errors.undiagnosed, desc: "只计数，不写回" } }),
            h(SourceTile, { s: { label: "高频 Top", count: (errors.top || [])[0]?.hits ?? 0, desc: "单条最高命中" } })),
          (errors.top || []).length
            ? h("div", { style: { ...S.card, padding: 0, marginTop: 6 } },
                (errors.top || []).map((r) => h("div", {
                  key: r.id,
                  style: { ...S.row, gap: 8, padding: "6px 10px", borderBottom: S.line?.borderBottom ?? "1px solid rgba(127,127,127,.18)", alignItems: "center" },
                },
                  h("span", { style: { ...S.soft2, padding: "0 6px", borderRadius: 6, fontSize: 11, fontVariantNumeric: "tabular-nums" } }, `hits ${r.hits}`),
                  h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.what),
                  h("span", { style: { fontSize: 11, opacity: r.undiagnosed ? 0.55 : 0.85, maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.undiagnosed ? "未诊断" : r.lesson || "—"),
                )))
            : h("div", { style: { ...S.dim, padding: "6px 2px" } }, "台账为空"),

          h(SectionTitle, null, `三、skill 经验（${skills.count ?? 0} 份草稿）`),
          (skills.items || []).length
            ? h("div", { style: { ...S.card, padding: 0 } },
                (skills.items || []).map((d, i) => h("div", {
                  key: `${d.title}-${i}`,
                  style: { ...S.row, gap: 8, padding: "6px 10px", borderBottom: i === (skills.items.length - 1) ? "none" : "1px solid rgba(127,127,127,.18)" },
                },
                  h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, d.title || "（无标题）"),
                  h("span", { style: { ...S.dim, fontSize: 11 } }, d.status || "—"),
                  h("span", { style: { fontSize: 11, fontVariantNumeric: "tabular-nums" } }, `ok ${d.ok} / fail ${d.fail}`),
                )))
            : h("div", { style: { ...S.dim, padding: "6px 2px" } }, "还没有草稿：同一条弯路复现 3 次且写了根因才会起草"),

          h(SectionTitle, null, "四、分类"),
          h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap" } },
            Object.entries(modes).map(([k, v]) => h("span", { key: `m-${k}`, style: { ...S.soft2, padding: "2px 8px", borderRadius: 999, fontSize: 11 } }, `${k} ${v}`))),
          h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap", marginTop: 6 } },
            subjects.map((r) => h("span", { key: `s-${r.subject}`, style: { ...S.soft2, padding: "2px 8px", borderRadius: 999, fontSize: 11 } }, `${r.subject} ${r.count}`))),

          h(SectionTitle, null, "五、接口"),
          h("div", { style: { ...S.card, padding: 0 } },
            ENDPOINTS.map(([m, p, d], i) => h("div", {
              key: p + m,
              style: { ...S.row, gap: 8, padding: "5px 10px", borderBottom: i === ENDPOINTS.length - 1 ? "none" : "1px solid rgba(127,127,127,.18)" },
            },
              h("span", { style: { ...S.soft2, padding: "0 6px", borderRadius: 6, fontSize: 11, minWidth: 62, textAlign: "center" } }, m),
              h("code", { style: { fontSize: 11.5 } }, `/api/dsh-memory${p}`),
              h("span", { style: { ...S.dim, fontSize: 11, marginLeft: "auto" } }, d),
            ))),
        );
      }

      // ── 修改 ───────────────────────────────────────────────────────────────
      // 2026-12-09：把「看得见但改不动」补上。所有写操作都走服务端白名单，前端只负责收集字段。
      const FIELD = { ...S.card, padding: "4px 8px", fontSize: 12.5, width: "100%", boxSizing: "border-box", background: "transparent", color: "inherit", border: "1px solid rgba(127,127,127,.35)", borderRadius: 6 };

      function Field(props) {
        const { label, value, onChange, area, placeholder } = props || {};
        const common = { value: value ?? "", placeholder, onChange: (e) => onChange?.(e.target.value), style: FIELD, spellCheck: false };
        return h("label", { style: { display: "flex", flexDirection: "column", gap: 4, flex: "1 1 220px", minWidth: 160 } },
          h("span", { style: { fontSize: 11, opacity: 0.7 } }, label),
          area ? h("textarea", { ...common, rows: 3, style: { ...FIELD, resize: "vertical", fontFamily: "inherit" } }) : h("input", common),
        );
      }

      function Notice(props) {
        if (!props?.text) return null;
        return h("div", { style: { ...S.soft2, padding: "4px 8px", borderRadius: 6, fontSize: 11.5 } }, props.text);
      }

      function Editor() {
        const [notice, setNotice] = React.useState("");
        const [busy, setBusy] = React.useState("");

        // 事实编辑
        const [factId, setFactId] = React.useState("");
        const [fact, setFact] = React.useState(null);
        // 台账
        const [ledger, setLedger] = React.useState({ rows: [], total: 0, only: "all", q: "" });
        const [openLedger, setOpenLedger] = React.useState(null);
        // 归一
        const [norm, setNorm] = React.useState(null);
        // 检索调试
        const [probeQ, setProbeQ] = React.useState("");
        const [probe, setProbe] = React.useState(null);
        // 技能与审计
        const [skills, setSkills] = React.useState([]);
        const [audit, setAudit] = React.useState([]);

        const run = async (tag, path, body, after) => {
          setBusy(tag);
          setNotice("");
          try {
            const r = await call(path, body === undefined ? "GET" : "POST", body);
            after?.(r?.data ?? r);
          } catch (e) {
            setNotice(`失败：${String(e?.message || e)}`);
          } finally {
            setBusy("");
          }
        };

        const loadLedger = (opts = {}) =>
          run("ledger", "/ledger", { limit: 20, only: ledger.only, q: ledger.q, ...opts }, (d) =>
            setLedger((prev) => ({ ...prev, rows: d.rows || [], total: d.total ?? 0 })),
          );
        const loadSkills = () => run("skills", "/skill", { action: "list" }, (d) => setSkills(d.items || []));
        const loadAudit = () => run("audit", "/audit", undefined, (d) => setAudit(d.rows || []));

        React.useEffect(() => {
          loadLedger();
          loadSkills();
          loadAudit();
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, []);

        const loadFact = () => run("fact", "/fact", { id: factId }, (d) => (d.fact ? setFact(d.fact) : setNotice("没找到这条")));
        const saveFact = () =>
          run("save", "/update", {
            id: fact?.id,
            patch: { value: fact.value, subject: fact.subject, predicate: fact.predicate, tags: fact.tags, pinned: fact.pinned },
          }, (d) => (d.ok ? setNotice("已保存，FTS 与 markdown 已同步") : setNotice(`未保存：${d.code || ""}`)));

        return h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
          h(Notice, { text: notice }),

          // 一、事实编辑
          h(SectionTitle, null, "一、事实编辑（先按 id 或 id 片段载入）"),
          h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap" } },
            h(Field, { label: "id", value: factId, onChange: setFactId, placeholder: "m_xxxx 或末 5 位" }),
            h(Btn, { onClick: loadFact, disabled: busy === "fact" }, busy === "fact" ? T.loading : "载入")),
          fact && h("div", { style: { ...S.card, padding: 8, display: "flex", flexDirection: "column", gap: 6 } },
            h("div", { style: { fontSize: 11, opacity: 0.7 } }, `${fact.id} · ${fact.status || ""} · ${fact.source_type || ""}`),
            h(Field, { label: "内容 value", value: fact.value, area: true, onChange: (v) => setFact({ ...fact, value: v }) }),
            h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap" } },
              h(Field, { label: "subject", value: fact.subject, onChange: (v) => setFact({ ...fact, subject: v }) }),
              h(Field, { label: "predicate", value: fact.predicate, onChange: (v) => setFact({ ...fact, predicate: v }) }),
              h(Field, { label: "tags（逗号分隔）", value: (fact.tags || []).join(", "), onChange: (v) => setFact({ ...fact, tags: v.split(/,\s*/).filter(Boolean) }) })),
            h("div", { style: { ...S.row, gap: 8 } },
              h("label", { style: { ...S.row, gap: 4, fontSize: 12 } },
                h("input", { type: "checkbox", checked: Boolean(fact.pinned), onChange: (e) => setFact({ ...fact, pinned: e.target.checked }) }), "置顶"),
              h(Btn, { onClick: saveFact, disabled: busy === "save" }, busy === "save" ? T.saving : "保存"),
              h(Btn, { onClick: () => { setFact(null); setNotice(""); } }, "取消")),
          ),

          // 二、台账
          h(SectionTitle, null, "二、错误台账（补根因）"),
          h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap", alignItems: "flex-end" } },
            h(Field, { label: "搜索", value: ledger.q, onChange: (v) => setLedger({ ...ledger, q: v }), placeholder: "命令 / 现象 / 教训" }),
            h(Btn, {
              onClick: () => {
                const nextOnly = ledger.only === "undiagnosed" ? "all" : "undiagnosed";
                setLedger({ ...ledger, only: nextOnly });
                loadLedger({ only: nextOnly });
              },
            }, ledger.only === "undiagnosed" ? "只看未诊断 ✓" : "只看未诊断"),
            h(Btn, { onClick: () => loadLedger() }, busy === "ledger" ? T.loading : T.refresh),
            h("span", { style: { ...S.dim, fontSize: 11, marginLeft: "auto" } }, `共 ${ledger.total} 条`)),
          h("div", { style: { ...S.card, padding: 0 } },
            (ledger.rows || []).map((r, i) => h("div", { key: r.id, style: { borderBottom: i === ledger.rows.length - 1 ? "none" : "1px solid rgba(127,127,127,.18)" } },
              h("div", {
                style: { ...S.row, gap: 8, padding: "6px 10px", cursor: "pointer", alignItems: "center" },
                onClick: () => setOpenLedger(openLedger === r.id ? null : r.id),
              },
                h("span", { style: { ...S.soft2, padding: "0 6px", borderRadius: 6, fontSize: 11 } }, `hits ${r.hits}`),
                h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, String(r.cmd || r.symptom || "")),
                h("span", { style: { ...S.dim, fontSize: 11 } }, r.lesson ? "已诊断" : "未诊断")),
              openLedger === r.id && h(LedgerEditor, {
                row: r,
                busy,
                onSave: (patch) =>
                  run("ledger-save", "/ledger-update", { id: r.id, ...patch }, (d) => {
                    setOpenLedger(null);
                    setNotice(d.ok ? `#${r.id} 已更新${d.diagnosed ? "（进已诊断）" : ""}` : `未更新：${d.code || ""}`);
                    loadLedger();
                  }),
                onDelete: () =>
                  run("ledger-delete", "/ledger-update", { id: r.id, status: "deleted" }, () => {
                    setOpenLedger(null);
                    loadLedger();
                  }),
              }),
            )),
            !ledger.rows?.length && h("div", { style: { ...S.dim, padding: 10 } }, "没有记录")),

          // 三、归一
          h(SectionTitle, null, "三、主语别名归一"),
          h("div", { style: { ...S.row, gap: 6 } },
            h(Btn, { onClick: () => run("norm", "/normalize", { dryRun: true }, (d) => setNorm({ ...d, applied: false })) }, busy === "norm" ? T.loading : "预览"),
            h(Btn, {
              disabled: !norm || !(norm.count > 0),
              onClick: () => run("norm-apply", "/normalize", { apply: true }, (d) => setNorm({ ...d, applied: true })),
            }, "应用")),
          norm && h("div", { style: { ...S.card, padding: 8, fontSize: 11.5 } },
            h("div", null, `${norm.count ?? 0} 条待归一${norm.applied ? `，已更新 ${norm.updated ?? 0}` : ""}`),
            (norm.changes || []).slice(0, 12).map((c, i) => h("div", { key: i, style: { ...S.dim } }, `${c.from} → ${c.to}`)),
          ),

          // 四、检索调试
          h(SectionTitle, null, "四、检索调试（看为什么命中 / 为什么没命中）"),
          h("div", { style: { ...S.row, gap: 6, flexWrap: "wrap" } },
            h(Field, { label: "query", value: probeQ, onChange: setProbeQ, placeholder: "输入一句自然语言" }),
            h(Btn, { onClick: () => run("probe", "/probe", { q: probeQ, limit: 8 }, (d) => setProbe(d)) }, busy === "probe" ? T.loading : "检索")),
          probe && h("div", { style: { ...S.card, padding: 0 } },
            h("div", { style: { ...S.dim, fontSize: 11, padding: "6px 10px" } }, `${probe.ms ?? 0}ms · 阈值 relMin=${probe.relMin ?? "—"} · ${(probe.rows || []).length} 条`),
            (probe.rows || []).map((r, i) => h("div", { key: r.id, style: { ...S.row, gap: 8, padding: "5px 10px", borderTop: "1px solid rgba(127,127,127,.18)" } },
              h("span", { style: { fontVariantNumeric: "tabular-nums", fontSize: 11, minWidth: 52 } }, Number(r.rel || 0).toFixed(3)),
              r.belowThreshold && h("span", { style: { ...S.soft2, padding: "0 6px", borderRadius: 6, fontSize: 10.5 } }, "低于阈值"),
              h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, `${r.subject}/${r.predicate} · ${r.value}`),
            ))),

          // 五、技能
          h(SectionTitle, null, "五、skill 经验推进"),
          h("div", { style: { ...S.card, padding: 0 } },
            skills.map((d, i) => h("div", { key: d.fileName || d.name || i, style: { ...S.row, gap: 8, padding: "6px 10px", borderTop: i ? "1px solid rgba(127,127,127,.18)" : "none" } },
              h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, d.title || d.name || "—"),
              h("span", { style: { ...S.dim, fontSize: 11 } }, `${d.status || ""} ok ${d.successCount ?? 0}/fail ${d.failCount ?? 0}`),
              h(Btn, { onClick: () => run("sk-ok", "/skill", { action: "promote", target: d.fileName || d.name, outcome: "success" }, loadSkills) }, "成功+1"),
              h(Btn, { onClick: () => run("sk-fail", "/skill", { action: "promote", target: d.fileName || d.name, outcome: "fail" }, loadSkills) }, "失败+1"),
              h(Btn, { danger: true, onClick: () => { if (window.confirm("删除这份草稿？")) run("sk-rm", "/skill", { action: "remove", target: d.fileName || d.name }, loadSkills); } }, "删"),
            )),
            !skills.length && h("div", { style: { ...S.dim, padding: 10 } }, "还没有草稿")),

          // 六、审计
          h(SectionTitle, null, "六、写入审计（最近 20 条）"),
          h(Btn, { onClick: loadAudit }, busy === "audit" ? T.loading : T.refresh),
          h("div", { style: { ...S.card, padding: 0, marginTop: 6 } },
            audit.map((a, i) => h("div", { key: a.id, style: { ...S.row, gap: 8, padding: "4px 10px", borderTop: i ? "1px solid rgba(127,127,127,.18)" : "none", fontSize: 11.5 } },
              h("span", { style: { ...S.dim, minWidth: 130 } }, String(a.at || "").slice(0, 19).replace("T", " ")),
              h("span", { style: { ...S.soft2, padding: "0 6px", borderRadius: 6, minWidth: 92, textAlign: "center" } }, a.action),
              h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, a.target || ""))),
            !audit.length && h("div", { style: { ...S.dim, padding: 10 } }, "还没有写入记录")),
        );
      }

      function LedgerEditor(props) {
        const { row, busy, onSave, onDelete } = props || {};
        const [root, setRoot] = React.useState(row.root_cause || "");
        const [lesson, setLesson] = React.useState(row.lesson || "");
        const [where, setWhere] = React.useState(row.where_solution || "");
        return h("div", { style: { ...S.soft2, padding: 8, display: "flex", flexDirection: "column", gap: 6 } },
          h("div", { style: { fontSize: 11, opacity: 0.8 } }, `${row.cmd || ""}${row.symptom ? `｜${row.symptom}` : ""}`),
          h(Field, { label: "根因 root_cause（改了会重算签名）", value: root, onChange: setRoot }),
          h(Field, { label: "教训 lesson", value: lesson, area: true, onChange: setLesson }),
          h(Field, { label: "解法位置", value: where, onChange: setWhere }),
          h("div", { style: { ...S.row, gap: 6 } },
            h(Btn, { onClick: () => onSave({ root_cause: root, lesson, where_solution: where }), disabled: busy === "ledger-save" }, busy === "ledger-save" ? T.saving : T.save),
            h(Btn, { danger: true, onClick: onDelete }, "软删")),
        );
      }

      // ── 外壳 ───────────────────────────────────────────────────────────────
      const TABS = ["overview", "sources", "edit", "browse", "review", "maintenance", "config", "log"];

      function StatusBar(props) {
        const { p } = props || {};
        const c = p.stats?.counts || {};
        const probed = p.phase === "error" ? "失败" : p.phase === "loading" ? T.probing : T.connected;
        const diagCounts = p.diag?.counts || {};
        const active = c.active ?? diagCounts.active ?? 0;
        const staged = diagCounts.staged ?? 0;
        const pending = c.pending ?? 0;
        const archive = c.archived ?? diagCounts.archive ?? 0;
        return h("div", { style: { ...S.row, fontSize: 12, gap: 10, padding: "6px 0", borderBottom: S.line } },
          h("span", { style: p.phase === "error" ? S.danger : p.phase === "ready" ? S.ok : S.dim }, `● ${probed}`),
          h("code", { style: { fontSize: 11, opacity: 0.8 } }, p.base || apiBase),
          h(Dim, null, `v${p.diag?.version || "?"}`),
          h("span", null, `活跃 ${n(active)}`),
          h("span", null, `待审 ${n(pending)}`),
          h("span", null, `暂存 ${n(staged)}`),
          h("span", null, `归档 ${n(archive)}`),
          h(Btn, { onClick: () => p.reload(), style: { marginLeft: "auto", padding: "2px 8px" } }, T.retry),
        );
      }

      /** 完整面板：设置分区与 main 槽位共用。 */
      function SettingsPage(props) {
        const p = usePanel();
        const [tab, setTab] = React.useState("overview");
        const size = props?.size;
        return h("section", { style: { display: "flex", flexDirection: "column", gap: 8, fontSize: 13, color: "inherit", maxWidth: size ? undefined : 980 } },
          h("div", { style: { ...S.row, justifyContent: "space-between" } },
            h("div", null,
              h("div", { style: { fontSize: 16, fontWeight: 650 } }, T.title),
              h(Dim, null, "本地长期记忆：事实、技能、教训、决策与错误台账"),
            ),
          ),
          h(StatusBar, { p }),
          p.phase === "error" ? h(ErrorBanner, { error: p.error, onRetry: p.reload, tried: p.tried, diag: p.failedDiag }) : null,
          p.phase === "error" ? null : h("div", { role: "tablist", style: { ...S.row, gap: 4, flexWrap: "wrap" } },
            TABS.map((k) => h("button", {
              key: k,
              role: "tab",
              type: "button",
              "aria-selected": tab === k,
              onClick: () => setTab(k),
              style: {
                ...S.btn,
                fontWeight: tab === k ? 650 : 400,
                borderColor: tab === k ? "currentColor" : "rgba(127,127,127,.35)",
                background: tab === k ? S.soft2 : "transparent",
              },
            }, T.tabs[k])),
          ),
          p.phase === "error" ? null : h(StateBlock, { phase: p.phase, error: p.error, onRetry: p.reload },
            h("div", { key: tab, style: { paddingTop: 4 } },
              tab === "overview" ? h(Overview, { p, onGoto: setTab })
                : tab === "sources" ? h(Sources, null)
                : tab === "edit" ? h(Editor, null)
                : tab === "browse" ? h(Browse, { p })
                : tab === "review" ? h(Review, null)
                : tab === "maintenance" ? h(Maintenance, null)
                : tab === "config" ? h(ConfigTab, null)
                : h(LogTab, { p }),
            ),
          ),
        );
      }

      /** sidebar.pannellist：纯图标列表，按钮由侧边栏渲染，这里只给图标 + 计数 badge。 */
      function SidebarCard(props) {
        const counts = useCounts();
        const [hint, setHint] = React.useState(false);
        const active = Number(counts?.active || 0);
        const pending = Number(counts?.pending || 0);
        const size = Number(props?.size || 18);
        const title = `记忆库 · 活跃 ${active} / 待审 ${pending}（设置 → 记忆库）`;
        return h("span", {
          title,
          style: { display: "inline-flex", alignItems: "center", gap: 4, color: "inherit", position: "relative" },
          onClick: () => setHint((v) => !v),
        },
          h("svg", {
            width: size, height: size, viewBox: "0 0 24 24", fill: "none",
            stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round",
            "aria-label": T.title,
          },
            h("path", { d: "M12 4a3 3 0 0 0-3 3v1.2A3.4 3.4 0 0 0 6 11.5c0 .9.3 1.7.9 2.3A3 3 0 0 0 9 19h1a2 2 0 0 0 2-2V4z" }),
            h("path", { d: "M12 4a3 3 0 0 1 3 3v1.2a3.4 3.4 0 0 1 3 3.3c0 .9-.3 1.7-.9 2.3A3 3 0 0 1 15 19h-1a2 2 0 0 1-2-2V4z" }),
          ),
          pending > 0 ? h("span", {
            style: {
              fontSize: 9, lineHeight: "12px", padding: "0 3px", borderRadius: 6,
              background: S.soft2, border: S.line, fontVariantNumeric: "tabular-nums",
            },
          }, `${active}/${pending}`) : null,
          hint ? h("span", {
            style: { position: "absolute", left: 0, top: "100%", marginTop: 6, whiteSpace: "nowrap", fontSize: 11, padding: "3px 6px", borderRadius: 6, background: S.soft2, border: S.line, zIndex: 10 },
          }, "在 设置 → 记忆库 打开") : null,
        );
      }

      function apply(ctx) {
        try {
          ctx.locale?.register?.(NS, { zh: { meta: { title: T.title, description: "本地长期记忆库" } } });
        } catch {
          /* 老宿主没有 locale.register */
        }
        const offs = [];
        const mount = (slot, Component, key) => {
          try {
            const reg = { name: slot, id: "dsh-memory", order: 30, label: () => T.title, locale: NS };
            if (key) reg.key = key; // 只有 main 槽位用 key；settings/sidebar 复用同名 key 会被宿主去重吞掉
            const off = ctx.slots.inject(slot, () =>
              ctx.slots.register(reg, Component),
            );
            offs.push(off);
          } catch (error) {
            // 该 slot 在此版本不存在时跳过，不影响其它入口
            try {
              console.warn("[dsh-memory] slot missing", slot, error);
            } catch {
              /* ignore */
            }
          }
        };
        mount("settings.section", SettingsPage);
        mount("sidebar.pannellist", SidebarCard);
        mount("main", SettingsPage, "dsh-memory");
        const dispose = () => {
          for (const off of offs) {
            try {
              off?.();
            } catch {
              /* ignore */
            }
          }
        };
        if (typeof ctx.effect === "function") {
          try {
            ctx.effect(() => dispose);
          } catch {
            /* ignore */
          }
        }
        return dispose;
      }

      module.exports = { inject: ["slots", "locale"], apply };
      return module.exports;
    } catch (err) {
      // 加载期不静默：打印错误并挂一张纯文本错误卡，避免面板整个消失。
      console.error("[dsh-memory] client load failed", err);
      const makeErrorCard = (req) => {
        try {
          const R = req("react");
          const msg = String(err?.stack || err?.message || err);
          const Comp = () =>
            R.createElement(
              "div",
              { style: { border: "1px solid currentColor", borderRadius: 8, padding: 10, margin: 8, fontSize: 12, color: "var(--danger, #e05252)" } },
              R.createElement("strong", null, "记忆库面板加载失败"),
              R.createElement("pre", { style: { whiteSpace: "pre-wrap", fontSize: 11, opacity: 0.8 } }, msg),
            );
          return Comp;
        } catch {
          return () => null;
        }
      };
      module.exports = {
        inject: ["slots", "locale"],
        __error: String(err?.message || err),
        apply: (ctx) => {
          try {
            ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: "dsh-memory", order: 30, label: () => "记忆库" }, makeErrorCard(require)));
          } catch {
            /* ignore */
          }
        },
      };
      return module.exports;
    }
  },
});