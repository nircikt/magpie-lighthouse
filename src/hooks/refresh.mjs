// ③ auth.refresh —— 续期
//
// ═══ 两条链路，续期方式完全不同 ═══════════════════════════════════════
//   `kind: "oauth"`（默认）：
//     宿主手里的 `access` 是 2 小时的 JWT，`metadata.ot_session`（或 `refresh`）是长期
//     `__Secure-ot_session`。续期 = **再调一次** `OAuthIssueAccessToken`，不用重新扫码。
//     第二代（没有 ot_session、只有 JWT 的那种，见 methods.mjs 的无浏览器兜底）
//     走 `OAuthRefreshToken`。
//
//   `kind: "cookie"`：控制台 `uin`+`skey`。
//     上游没有续期接口（会话一直有效，直到用户登出控制台）。所以**原样返回**，
//     不编造过期时间、不假装续期成功。
//
// ═══ 合并语义（铁律 3） ═══════════════════════════════════════════════
//   宿主拿这个返回值去覆盖账号记录。只返回新字段会把 `metadata.openid/uin/skey`
//   这些 loader 随时要用的东西**抹掉**。所以这里永远返回「旧对象 + 新字段」的合并结果，
//   且空串/undefined 视为「这次没给新值」而不是「清空」。
//
// ═══ 什么时候算「真失效」 ═════════════════════════════════════════════
//   判据只有五个（`wechat.mjs` 的 `FATAL_AUTH_RE`，别再各写一份）：
//   `NEED_UIN_AND_SKEY`、`VERIFY_*`、`code 10050000`、`SESSION_EXPIRED`、`INVALID_REFRESH_TOKEN`。
//   只有这些才给错误挂 `signIn: "expired"`；其余（网络、上游 5xx、参数问题）
//   一律原样返回 —— 把一个好账号标成「需要重新登录」比不续期更糟。

import { FATAL_AUTH_RE, LoginError, OAUTH_BASE, issueAccessToken, looksLikeAccessToken, looksLikeRefreshToken, readTokenClaims, refreshOAuthToken } from "../login/wechat.mjs"
import { redactSecrets } from "../errors.mjs"

const INFLIGHT_KEY = Symbol.for("magpie.lighthouse.refreshInflight")

/**
 * 「还新鲜就先不动网络」的阈值 —— 必须**明显大于**宿主的 `refreshLead`。
 *
 * ⚠ 这个数字不是随便定的，它和 auth.mjs 的 `refreshLead`（默认 30 分钟）耦合：
 *   宿主是「距到期 30 分钟时调一次 refresh」。如果这里的阈值小于 30 分钟
 *   （比如 5 分钟），那一次调用回来时剩余时间正好是 30 分钟 > 阈值 → 直接跳过，
 *   于是**永远续不上**，等到真过期就变「需要重新登录」。
 *   取 40 分钟：到点续期一定放行，而宿主启动/加载时（token 刚发、剩 ~2 小时）
 *   不会白换一次。
 */
export const REFRESH_LEAD_GUARD_MS = 45 * 60 * 1000

/** 登录真失效的判据（与 wechat.mjs FATAL_AUTH_RE 同源）。 */
const FATAL_RE = FATAL_AUTH_RE

/**
 * 凭据属于哪条链路。
 *
 * 显式 `metadata.kind` 优先（methods.mjs 登录时就写好了）；
 * 老账号没有这个字段，只能按形状反推：有 ot_session → oauth，有 uin+skey → cookie。
 *
 * @param {any} creds
 * @returns {"oauth" | "cookie" | "unknown"}
 */
export function kindOf(creds) {
  const declared = String(creds?.metadata?.kind ?? "").trim()
  if (declared === "oauth" || declared === "cookie") return declared
  // 只有长效 refreshToken（没有 ot_session）的账号同样是 oauth 链路
  if (refreshTokenOf(creds)) return "oauth"
  if (sessionOf(creds)) return "oauth"
  if (creds?.metadata?.uin && creds?.metadata?.skey) return "cookie"
  if (looksLikeAccessToken(tokenOf(creds))) return "oauth"
  return "unknown"
}

/**
 * 取长期凭据 `__Secure-ot_session`。
 *
 * 三个可能的位置都要看：`metadata.ot_session` 是标准位；`refresh` 是登录时留给宿主的
 * 续期字段（methods.mjs 把 session 放在这里）；`access` 在「只拿到 session、还没换 JWT」
 * 的中间态里也可能就是它。
 *
 * @param {any} creds
 * @returns {string}
 */
export function sessionOf(creds) {
  const candidates = [creds?.metadata?.ot_session, creds?.refresh, creds?.access, creds?.key]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    // 只认「像 ot_session 的值」：`<uuid>.<43 字符>` 或至少不含空白的长串；
    // 不能把控制台 cookie 串（`uin=…; skey=…`）误当成 session
    if (!s || s.includes("=") || /\s/.test(s)) continue
    // ⚠ 也不能把官方长效 refreshToken 当成 ot_session：它同样形如 `<uuid>.<数字>.<43 字符>`，
    //   拿去打 OAuthIssueAccessToken 只会得到 VERIFY_USER_FAILED。两者形状必须分开判。
    if (looksLikeRefreshToken(s)) continue
    if (/^[A-Za-z0-9_\-.]{16,4096}$/.test(s) && !looksLikeAccessToken(s)) return s
  }
  return ""
}

/**
 * 取官方长效 refreshToken（桌面客户端那枚，`<jti>.<n>.<43 字符>`）。
 *
 * 位置：`refresh`（登录时 methods.mjs 写这儿）或 `metadata.refreshToken`。
 * 只认形状，不在这里校验 jti 归属（归属在 wechat 的 refreshTokenFor 里做）。
 *
 * @param {any} creds
 * @returns {string}
 */
export function refreshTokenOf(creds) {
  const candidates = [creds?.refresh, creds?.metadata?.refreshToken, creds?.refreshToken]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    if (looksLikeRefreshToken(s)) return s
  }
  return ""
}

/**
 * 取当前 JWT。
 * @param {any} creds
 * @returns {string}
 */
export function tokenOf(creds) {
  const candidates = [creds?.access, creds?.key, creds?.metadata?.accessToken]
  for (const c of candidates) {
    const s = String(c ?? "").trim()
    if (looksLikeAccessToken(s)) return s
  }
  return ""
}

/**
 * 凭据的到期时刻（epoch ms）。取不到返回 0。
 *
 * `expires` 优先；没有就从 JWT 的 `exp` 推（秒 → 毫秒）。
 *
 * @param {any} creds
 * @param {() => number} [now]
 * @returns {number}
 */
export function expiryOf(creds, now = Date.now) {
  const declared = Number(creds?.expires)
  if (Number.isFinite(declared) && declared > 0) return declared
  const claims = readTokenClaims(tokenOf(creds))
  if (claims.exp) return claims.exp * 1000
  return 0
}

/**
 * 合并凭据 —— 本文件唯一的「写」操作。
 *
 * 规则：
 *   · 旧字段全部保留（这是「合并语义」的全部意义）；
 *   · `patch` 里的 undefined / null / 空串 → 视为「这次没给新值」，**不覆盖**；
 *   · `metadata` 深合并一层（loader 要的 openid/uin/skey/kind 都在里面）。
 *
 * @param {any} old 旧 creds
 * @param {any} patch 新字段
 * @returns {any} 合并后的新对象（旧对象不被修改）
 */
export function mergeCreds(old, patch) {
  const base = old && typeof old === "object" ? { ...old } : {}
  const add = patch && typeof patch === "object" ? patch : {}
  const usable = (v) => {
    if (v === undefined || v === null) return false
    if (typeof v === "string" && !v.trim()) return false
    return true
  }

  for (const [key, value] of Object.entries(add)) {
    if (key === "metadata") continue
    if (!usable(value)) continue
    base[key] = value
  }

  if (usable(add.metadata) || (old?.metadata && typeof old.metadata === "object")) {
    const nextMeta = { ...(old?.metadata && typeof old.metadata === "object" ? old.metadata : {}) }
    for (const [key, value] of Object.entries(add.metadata ?? {})) {
      if (!usable(value)) continue
      nextMeta[key] = value
    }
    if (Object.keys(nextMeta).length) base.metadata = nextMeta
  }

  return base
}

/**
 * 续期失败但账号未必坏：返回 `kept`，让宿主保留账号并可稍后重试。
 *
 * `signIn: "kept"` 是宿主契约里的显式「这次没换成，但别踢人」信号。
 *
 * @param {string} reason
 * @param {string} code
 * @param {any} original
 * @returns {any}
 */
function kept(reason, code, original) {
  return mergeCreds(original, {
    signIn: "kept",
    lastRefreshAt: Date.now(),
    metadata: {
      lastRefreshError: {
        code: code || "REFRESH_FAILED",
        message: redactSecrets(reason || "续期失败").slice(0, 300),
      },
    },
  })
}

/**
 * 成功续期：写入新凭据，同时清掉上一次失败留下的 `signIn:"kept"` 与 `lastRefreshError`。
 * 否则账号明明已经续上，宿主还会继续显示旧错误（甚至不落库新 token）。
 */
function success(original, patch) {
  const merged = mergeCreds(original, patch)
  delete merged.signIn
  if (merged.metadata && typeof merged.metadata === "object") {
    delete merged.metadata.lastRefreshError
    // 成功续期说明 OAuth 链路已恢复：清掉之前的 cookie 降级标记/说明
    delete merged.metadata.fallback
    delete merged.metadata.note
  }
  return merged
}

/** 终局失效才 expired；其余抖动一律 kept（不伪造新 token）。 */
function refreshFailure(err, original) {
  const text = String(err?.message ?? err ?? "")
  if ((err instanceof LoginError && err.code === "EXPIRED") || FATAL_RE.test(text)) {
    const fatal = new Error(text || "登录态已失效")
    fatal.signIn = "expired"
    throw fatal
  }
  return kept(text || "续期失败", "REFRESH_FAILED", original)
}

/**
 * 续期核心（钩子和测试都走这里）。
 *
 * @param {any} creds 宿主给的账号对象
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   base?: string,
 *   force?: boolean,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<any>} **合并**后的完整 creds（永远返回对象，不会 undefined）
 */
export async function refreshAccount(creds, options = {}) {
  const original = creds && typeof creds === "object" ? creds : {}
  const { fetchImpl, now = Date.now, base, force = false } = options
  const kind = kindOf(original)

  // 旧链路：上游没有续期接口。原样返回 —— 不编造 expires，也不假装换了新 token。
  if (kind === "cookie") return mergeCreds(original, {})

  const session = sessionOf(original)
  const refreshToken = refreshTokenOf(original)
  const token = tokenOf(original)

  // 什么都没得续（既没 refreshToken、没 session，也没 JWT）：原样返回，让 loader 去报「未登录」。
  if (!refreshToken && !session && !token) return mergeCreds(original, {})

  if (!force && (refreshToken || session)) {
    // JWT 离到期还很远（宿主只是顺手调了一下）就不用动网络。
    // 判据见 REFRESH_LEAD_GUARD_MS 的注释：它必须明显大于宿主的 refreshLead。
    const exp = expiryOf(original, now)
    if (exp && exp - now() > REFRESH_LEAD_GUARD_MS) return mergeCreds(original, {})
  }

  try {
    // ① 官方长效 refreshToken 优先：这是唯一「过了 2 小时还能续」的凭据。
    if (refreshToken) {
      const renewed = await refreshOAuthToken(token, {
        base,
        fetchImpl,
        now,
        timeoutMs: options.timeoutMs,
        refreshToken,
      })
      const out = success(original, {
        access: renewed.accessToken,
        // refreshToken 若被上游轮换就同步换掉；没轮换则保持原值（mergeCreds 会保留旧值）
        ...(renewed.refreshToken ? { refresh: renewed.refreshToken } : {}),
        expires: renewed.expiresAt,
        metadata: {
          kind: "oauth",
          expires: renewed.expiresAt,
          refreshedAt: now(),
          ...(renewed.refreshToken ? { refreshToken: renewed.refreshToken } : {}),
        },
      })
      if (renewed.rotationRejected) {
        out.metadata = {
          ...(out.metadata ?? {}),
          lastRefreshError: {
            code: "REFRESH_TOKEN_ROTATION_REJECTED",
            message: "上游返回的新 refreshToken 与 accessToken 不配套，已保留旧值",
          },
        }
      }
      return out
    }

    if (session) {
      const issued = await issueAccessToken({
        session,
        base: base ?? OAUTH_BASE,
        fetchImpl,
        timeoutMs: options.timeoutMs,
        now,
      })
      return success(original, {
        access: issued.accessToken,
        expires: issued.expiresAt,
        metadata: {
          kind: "oauth",
          ot_session: session,
          expires: issued.expiresAt,
          refreshedAt: now(),
          ...(issued.userId ? { userId: issued.userId, openid: original?.metadata?.openid || issued.userId } : {}),
          ...(issued.claims?.nickname ? { nickname: issued.claims.nickname } : {}),
        },
      })
    }

    // ② 老账号（只有 2 小时 JWT、手里没有长效凭据）：只能拿 accessToken 去换。
    //   上游只在临期窗口内认这条路，过期后整条会话回收 → SESSION_EXPIRED。
    const renewed = await refreshOAuthToken(token, { base, fetchImpl, now, timeoutMs: options.timeoutMs })
    return success(original, {
      access: renewed.accessToken,
      expires: renewed.expiresAt,
      metadata: { expires: renewed.expiresAt, refreshedAt: now() },
    })
  } catch (err) {
    // 只要自己这枚 JWT 还没过期，就还能聊天：续期被拒不是「账号已死」。
    // 这条对有无长效凭据的账号都成立（有 RT 也可能被上游误判/轮换竞态）。
    const exp = expiryOf(original, now)
    if (exp && exp > now()) {
      return kept(String(err?.message ?? err ?? "续期失败"), "REFRESH_REJECTED_BUT_LIVE", original)
    }
    return refreshFailure(err, original)
  }
}

/**
 * magpie 的 `auth.refresh` 钩子。
 *
 * 签名按 SPEC 是 `async (creds) => creds`。这里额外兼容「宿主传的是 getter」——
 * magpie 的 loader/usage 收 getter，refresh 收对象，历史上两种写法都出现过，
 * 认错一次的表现是 `getAuth is not a function`，续期一次都跑不起来。
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   base?: string,
 *   force?: boolean,
 * }} [options]
 * @returns {(authOrGetter: any, provider?: any) => Promise<any>}
 */
export function refreshHook(options = {}) {
  return async (authOrGetter, _provider) => {
    const creds = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    // 同一账号并发 refresh 必须单飞：一次性 refreshToken 被两个请求同时消费时，
    // 一个会成功轮换、另一个拿到 INVALID_REFRESH_TOKEN，最坏把好账号标成需重登。
    const key = String(
      creds?.uid ?? creds?.accountId ?? creds?.metadata?.openid ?? creds?.refresh ?? creds?.access ?? "",
    )
    const inflight = (globalThis[INFLIGHT_KEY] ??= new Map())
    if (inflight.has(key)) return inflight.get(key)
    const task = refreshAccount(creds, options).finally(() => inflight.delete(key))
    inflight.set(key, task)
    return task
  }
}

export { FATAL_RE }
