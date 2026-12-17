// auth 对象装配 —— 各钩子摆到一起
//
// 数据字段（不是钩子，但决定 UI）：
//   icon           两处必须一致：这里（context.ICON）+ package.json 的 magpie.icon
//   maxConcurrency 恒 1：参考实现（ref-orcaterm）明确注释「上游额度按账号
//   共享、与它自己的桌面客户端共用，所以同时只能有一个在飞」。
//   实测（2026-11-30）：maxConcurrency=2 时 magpie 并发发两个请求，
//   被上游在 5 秒后断连（ECONNRESET）的正是并发中的那个；改成 1 后连测 6 次全过。
//                  节流（loader 的 pacer）。并发开大只会让同一个号更快撞 429，
//                  两个并发已经是「一个在等 6 秒窗口、另一个刚拿到锁」的极限。
//   refreshLead    距到期多久开始调 refresh（默认 30 分钟；可用 LIGHTHOUSE_REFRESH_LEAD_MS 覆盖）
//
// ⚠⚠ 「主动续期」的正确落点就是**这个字段**，不是在 loader 里偷偷续：
//   magpie 的契约是「宿主看 refreshLead，到点自己调 auth.refresh，并把返回的
//   access/refresh/expires **落库**」。插件在 loader 里刷出来的新 token 拿不到
//   写回宿主的入口 —— 刷了也存不进去，下一次请求还是旧 token，于是每个请求都刷一次，
//   既没用又正好撞上 10 次/分钟的节奏风控。所以：把 lead 调对，交给宿主执行。
//   新版 ot_session→JWT 链路的 access token 只有 2 小时，lead 必须远小于它。
//
// ⚠ 这里**不做**任何 io：装配阶段只摆函数，凭据由 loader / usage 各自去要。

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { PROVIDER, ICON } from "./context.mjs"
import { methods } from "./hooks/methods.mjs"
import { refreshHook } from "./hooks/refresh.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook } from "./hooks/usage.mjs"

/** 默认提前 30 分钟续期（SPEC：token 生命期 2 小时） */
export const REFRESH_LEAD_MS = 30 * 60_000

/** JWT 生命期 2 小时 —— 只用来算 clamp 上限，不参与业务判断 */
export const ACCESS_TOKEN_TTL_MS = 2 * 60 * 60_000

/**
 * lead 上限 40 分钟（= token 生命期的 1/3）。
 *
 * 为什么必须 clamp：lead 一旦逼近 token 生命期，账号从登录那刻起就「永远该刷新」，
 * 宿主会陷入连续刷新循环 —— 那正好是「每请求刷一次撞风控」的另一个版本。
 * 默认 30 分钟、用户设 10 分钟都在界内；设成 3 小时会被压回 40 分钟。
 */
export const REFRESH_LEAD_CAP_MS = Math.min(Math.floor(ACCESS_TOKEN_TTL_MS / 3), 40 * 60_000)

/**
 * 解析宿主该提前多久调续期。
 *
 * 优先级：`LIGHTHOUSE_REFRESH_LEAD_MS`（正整数才生效） → 默认 30 分钟。结果 clamp 到上限。
 *
 * @param {{ raw?: unknown, fallback?: number, cap?: number }} [options]
 * @returns {number}
 */
export function resolveRefreshLead({
  raw = process.env.LIGHTHOUSE_REFRESH_LEAD_MS,
  fallback = REFRESH_LEAD_MS,
  cap = REFRESH_LEAD_CAP_MS,
} = {}) {
  const n = Number(String(raw ?? "").trim())
  const lead = Number.isFinite(n) && n > 0 ? n : fallback
  return Math.max(0, Math.min(lead, cap))
}

/**
 * 插件选项（auth.options）：直接读 package.json 的 `magpie.options`。
 *
 * 为什么不在代码里现造一份：`magpie.options` 是宿主渲染 provider 卡片开关的唯一来源，
 * 代码里再造一份就等于两份真相 —— 改了一边，界面和实现对不上，而且不报错。
 * 现在它是 `{}`（无开关），读出来的也就是 `{}`；将来加了开关，这里自动跟上。
 *
 * 读失败（打包时被剥掉、路径异常）→ 返回 `{}`：没有开关也比装不上好。
 */
export function pluginOptions() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    // auth.mjs 在 src/ 下：插件根是 src/..，再往上会读到 node_modules/package.json
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"))
    const options = pkg?.magpie?.options
    return options && typeof options === "object" && !Array.isArray(options) ? options : {}
  } catch {
    return {}
  }
}

export function authHooks(input, options = {}) {
  return {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: 1,
    refreshLead: resolveRefreshLead(),
    methods: methods(),
    options: pluginOptions(),
    refresh: refreshHook(),
    loader: loaderHook(input, options),
    usage: usageHook(),
  }
}
