/**
 * /diag 的单一注册权（2026-11-17 A5 修复「双注册风险」）。
 *
 * 背景：/api/dsh-memory/diag 有两条注册路径——
 *   1) index.js 的常驻诊断端点 attachDiag()：store 没开也要能回答「为什么没开」；
 *   2) src/service.js 的路由表（service.diag()）：store 开了以后跟着整片 /api/dsh-memory/* 一起挂。
 * 同一条 path 被宿主二次注册会覆盖或抛错（见 src/service.js 的 mount 注释），面板可能拿到缺字段的
 * 那一份（例如缺 logTail 就永远显示「没有日志」）。
 *
 * 约定：注册前先 claim()，claim 成功者才是这条 path 的唯一 owner；后来者直接跳过。
 * 这里用模块级集合（index.js 与 service.js 由同一个 node 进程加载同一份文件 → 同一个集合实例）。
 */
const claimed = new Set();

/** 尝试占有某条 path；已被人占有返回 false。 */
export function claimDiagPath(path) {
  const key = String(path ?? "");
  if (!key || claimed.has(key)) return false;
  claimed.add(key);
  return true;
}

/** 只查询不占有（排障/测试用）。 */
export function isDiagClaimed(path) {
  return claimed.has(String(path ?? ""));
}

/** 当前 owner 列表（排障/测试用）。 */
export function claimedDiagPaths() {
  return [...claimed];
}
