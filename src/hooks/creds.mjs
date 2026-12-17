// 凭据归一：cookie 串 / JWT / oauth / 控制台 cookie → loader 能直接用的形状。
//
// 这里只做纯函数（无 IO、无网络）：loader、usage、refresh 都从这里取同一个分类器，
// 避免「loader 认成 Bearer、refresh 认成 cookie」这种跨路径漂移。

import { createHash } from "node:crypto"

/**
 * 上游 cookie 串 → `{ uin, skey, p_uin, p_skey }`。
 */
export function parseCookiePair(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  const out = { uin: "", skey: "", p_uin: "", p_skey: "" }
  for (const part of text.split(/[;&\s]+/)) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    if (k === "uin") out.uin = v
    else if (k === "skey") out.skey = v
    else if (k === "p_uin") out.p_uin = v
    else if (k === "p_skey") out.p_skey = v
  }
  if (!out.uin && out.p_uin) out.uin = out.p_uin
  if (!out.skey && out.p_skey) out.skey = out.p_skey
  return out.uin || out.skey ? out : null
}

/** JWT 一律 `eyJ` 开头（base64url 的 `{"`） */
function looksLikeJwt(value) {
  return /^eyJ[\w-]*\./.test(String(value ?? ""))
}

/**
 * 账号分桶 key。
 *
 * 为什么要哈希：这个 key 会进 pacer 的 Map，出错时也可能进日志/报错文案。
 * 把 uin/skey/token 直接当 key 等于把凭据抄了一份到内存表和错误信息里（SPEC §5.5）。
 * 用 sha256 前 16 位，同一账号稳定、不落明文。
 */
function bucketKey(kind, material) {
  return createHash("sha256").update(`${kind}:${String(material ?? "")}`).digest("hex").slice(0, 16)
}

/**
 * creds → 归一凭据；一个可用字段都没有 → null（= 未登录）。
 *
 * 形状（SPEC §4「loaderHook 拿到的 creds 形状」）：
 *   { type:"success", access, refresh, expires, accountId, uid,
 *     metadata: { kind:"oauth"|"cookie", openid?, uin?, skey? } }
 *
 * kind 缺失时按形状推断：`eyJ…` → oauth；含 `uin=`/`skey=` → cookie。
 */
export function credentialOf(auth) {
  if (!auth || typeof auth !== "object") return null
  const meta = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const access = String(auth.access ?? auth.key ?? meta.accessToken ?? "").trim()
  const declared = String(meta.kind ?? "").trim().toLowerCase()

  let kind = declared === "oauth" || declared === "cookie" ? declared : ""
  if (!kind) {
    if (looksLikeJwt(access)) kind = "oauth"
    else if (meta.uin && meta.skey) kind = "cookie"
    else {
      const pair = parseCookiePair(access)
      // 只有 JWT 才按 Bearer 发；残缺 cookie（只有 skey / 只有 uin）不能猜成 oauth
      kind = pair?.uin && pair.skey ? "cookie" : looksLikeJwt(access) ? "oauth" : ""
    }
  }

  if (kind === "oauth") {
    const token = access || String(meta.accessToken ?? "").trim()
    if (!token) return null
    const identity = String(meta.openid ?? auth.uid ?? auth.accountId ?? "")
    return {
      kind,
      token,
      uin: "",
      skey: "",
      p_uin: "",
      p_skey: "",
      identity,
      key: bucketKey("oauth", token),
      // 节流桶用稳定身份：token 续期后不该换一个桶重新获得突发额度
      lane: bucketKey("id", identity || token),
    }
  }
  if (kind === "cookie") {
    const pair =
      meta.uin && meta.skey
        ? {
            uin: String(meta.uin),
            skey: String(meta.skey),
            p_uin: String(meta.p_uin ?? ""),
            p_skey: String(meta.p_skey ?? ""),
          }
        : parseCookiePair(access)
    // cookie 必须 uin + skey 成对：上游对残缺 cookie 只会回 NEED_UIN_AND_SKEY
    if (!pair?.uin || !pair?.skey) return null
    return {
      kind,
      token: "",
      uin: pair.uin,
      skey: pair.skey,
      p_uin: pair.p_uin ?? "",
      p_skey: pair.p_skey ?? "",
      identity: String(meta.openid ?? auth.uid ?? pair.uin ?? ""),
      key: bucketKey("cookie", `${pair.uin}:${pair.skey}`),
      lane: bucketKey("id", String(meta.openid ?? auth.uid ?? pair.uin ?? `${pair.uin}:${pair.skey}`)),
    }
  }
  return null
}

/**
 * 归一凭据 → 上游鉴权头。
 *
 * ⚠ cookie 链路必须 uin + skey **成对**且都真实（SPEC §1.2）：
 *   只有 skey / 只有 p_uin+p_skey → NEED_UIN_AND_SKEY；假 skey → VERIFY_SKEY_UIN_FAILED。
 *   所以这里不造占位 uin。
 */
export function authHeaders(cred) {
  if (!cred) return {}
  if (cred.kind === "oauth") return { authorization: `Bearer ${cred.token}` }
  if (!cred.uin || !cred.skey) return {}
  const parts = [`uin=${cred.uin}`, `skey=${cred.skey}`]
  if (cred.p_skey) parts.push(`p_skey=${cred.p_skey}`)
  if (cred.p_uin) parts.push(`p_uin=${cred.p_uin}`)
  return { cookie: parts.join("; ") }
}
