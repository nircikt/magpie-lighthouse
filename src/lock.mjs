// 跨进程同步文件锁（`wx` 创建锁文件 + 过期清理）。
//
// 用于 sessions.json / net-state.json 这类 read-modify-write 的小状态：
// 宿主可能并发冷启动多个插件进程，没有锁时后写会覆盖前写。

import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* 极端环境下退化为忙等 */
    }
  }
}

/**
 * 同步锁：临界区只放「读一个小文件 → 合并 → 原子写」，不要放网络/大计算。
 *
 * 拿不到锁（超过 retries）时仍执行 fn —— 状态写入失败不应该拦住请求，
 * 但正常情况下 5 秒足够等到。
 */
export function withFileLockSync(dir, name, fn, { staleMs = 30_000, retries = 200, sleepMs = 5 } = {}) {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return fn()
  }
  const lock = join(dir, name)
  let acquired = false
  for (let i = 0; i < retries; i++) {
    try {
      const fd = openSync(lock, "wx")
      closeSync(fd)
      acquired = true
      break
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) {
          unlinkSync(lock)
          continue
        }
      } catch {
        /* 锁刚好消失：立即重试 */
      }
      sleepSync(sleepMs)
    }
  }
  try {
    return fn()
  } finally {
    if (acquired) {
      try {
        unlinkSync(lock)
      } catch {
        /* 已经释放 */
      }
    }
  }
}
