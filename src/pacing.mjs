// src/pacing.mjs —— 按账号（key）分时间轴的出站节奏闸
//
// 上游限流是 **10 次/分钟/账号**（SPEC §3），打满回的是 HTTP 200 + `{"code":429}`。
//
// ⚠ 2026-11-30 改了模型：早先是「固定 6 秒间隔」，实测这会白白拖慢——
//   magpie 的 `provider test` 连测两次，第二次光等闸就 6 秒，叠加上游 3~18 秒的
//   抖动，直接撞上宿主 24 秒超时（表现为 `no answer in 24s` 或 ECONNRESET）。
//   而上游真实语义是「每滚动分钟 10 次」，不是「每 6 秒一次」：突发 10 次是允许的。
//   所以改成**令牌桶**：容量 = 一分钟的配额（默认 10），每 `minIntervalMs` 回 1 个。
//
// 三条设计要点：
//   · **按 key 分时间轴**。A 号在等令牌时 B 号立刻就能走；一个号被限流不该把所有号拖慢。
//   · **取令牌是同步的**。JS 单线程保证原子：同一 key 的并发调用方按调用顺序扣减，
//     不会一起醒来一起发。桶空了才异步等，等到就立刻扣。
//   · **`penalize(key)` 后该 key 冷却**（默认 60s）并把桶清零 —— 429 之后继续按配额发，
//     等于持续撞墙。
//
// 可注入 `now` 与 `sleep`：测试用假时钟 + 记录型 sleep，完全不联网、不真睡。

import { MIN_REQUEST_INTERVAL_MS } from "./context.mjs"

/** 没有 key 的调用方落在这个桶（=「没有账号信息的那几个调用点」）。 */
const DEFAULT_KEY = "*"

/**
 * @param {{
 *   minIntervalMs?: number,   // 回一个令牌的间隔（默认 6000 = 每分钟 10 个）
 *   capacity?: number,        // 桶容量，默认按 minIntervalMs 推出「一分钟的配额」
 *   penaltyMs?: number,       // penalize() 之后该 key 的冷却时长（默认 60s）
 *   now?: () => number,       // 时钟；测试注入假时钟
 *   sleep?: (ms: number) => Promise<void>  // 睡眠；测试注入记录型假函数（默认 setTimeout）
 * }} [options]
 * @returns {{ wait(key?: string): Promise<void>, penalize(key?: string): void, tokens(key?: string): number }}
 */
export function createPacer({
  minIntervalMs = MIN_REQUEST_INTERVAL_MS,
  capacity,
  penaltyMs = 60_000,
  now = Date.now,
  sleep,
} = {}) {
  // 负数 / 非数一律当 0（= 关闭该闸），别让一个坏配置把所有请求卡死
  const gap = Number.isFinite(minIntervalMs) && minIntervalMs > 0 ? minIntervalMs : 0
  // ⚠ 默认容量 1（严格按 6s 间隔）：容量=10 的令牌桶在首分钟能发 19 次
  // （0ms 十次 + 6..54s 九次），超过上游 10 次/分钟的硬限。需要突发时用
  // `capacity` 选项或 `LIGHTHOUSE_BURST` 显式放开，并自行承担 429。
  const envBurst = Number(String(process.env.LIGHTHOUSE_BURST ?? "").trim())
  const cap =
    Number.isFinite(capacity) && capacity > 0
      ? Math.floor(capacity)
      : gap > 0
        ? Math.max(1, Number.isFinite(envBurst) && envBurst > 0 ? Math.floor(envBurst) : 1)
        : 1
  const penalty = Number.isFinite(penaltyMs) && penaltyMs > 0 ? penaltyMs : 0
  const clock = typeof now === "function" ? now : Date.now
  const nap =
    typeof sleep === "function" ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** key → { tokens: 剩余令牌（小数）, at: 上次结算时刻, coolUntil: 冷却到什么时候 } */
  const lanes = new Map()

  const laneOf = (key) => {
    const k = String(key ?? "").trim() || DEFAULT_KEY
    let lane = lanes.get(k)
    if (!lane) {
      lane = { tokens: cap, at: clock(), coolUntil: 0 }
      // 长期挂机 + 大量账号会让这个 map 慢慢长；超过上限时只回收「满桶且不在冷却」的桶
      // （不能清空：那等于给所有账号发新预算，正在冷却的号会立刻被再打一次）
      if (lanes.size >= 128) {
        const t = clock()
        for (const [other, l] of lanes) {
          if (l.coolUntil <= t && l.tokens >= cap) {
            lanes.delete(other)
            break
          }
        }
      }
      lanes.set(k, lane)
    }
    return lane
  }

  /** 按流逝时间补令牌（不补过容量上限） */
  const refill = (lane) => {
    const t = clock()
    if (gap > 0 && t > lane.at) {
      lane.tokens = Math.min(cap, lane.tokens + (t - lane.at) / gap)
      lane.at = t
    }
    return t
  }

  return {
    /**
     * 出网前 await：拿到一个令牌才放行。返回的 Promise 只表示「可以发了」。
     *
     * 扣减是**同步**完成的，所以同一 tick 里并发发起的 N 个请求会依次扣掉 N 个令牌，
     * 桶空之后的那些才需要等。
     */
    async wait(key) {
      if (gap === 0) return // 闸关掉：直接放行
      const lane = laneOf(key)
      for (;;) {
        const t = refill(lane)
        if (t < lane.coolUntil) {
          await nap(lane.coolUntil - t)
          continue
        }
        if (lane.tokens >= 1) {
          lane.tokens -= 1 // 同步扣，见上
          return
        }
        // 桶空：等下一个令牌到账（不足一个就按比例等）
        await nap(Math.ceil((1 - lane.tokens) * gap))
      }
    },

    /** 429 回来之后调用：本 key 冷却一段时间，并把桶清零（已欠的额度不会累积成突发）。 */
    penalize(key) {
      const lane = laneOf(key)
      const until = clock() + penalty
      if (until > lane.coolUntil) lane.coolUntil = until
      lane.tokens = 0
      lane.at = clock()
    },

    /** 诊断用：当前还剩多少令牌（测试断言用） */
    tokens(key) {
      const lane = laneOf(key)
      refill(lane)
      return lane.tokens
    },
  }
}
