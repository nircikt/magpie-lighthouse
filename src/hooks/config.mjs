// ① config —— 声明 provider 与静态模型表
//
// ⚠ `config.models` 必须有内容：它是**没人登录时**模型列表的唯一来源，
//   空了就是「插件装上了但显示 0 models」。
//
// ⚠⚠ **模型表是对象，键是真实模型显示名**（`cfg.models[<displayName>]`），不是数组、
//   也不是内部槽位名。写成数组会被 magpie 存成数组下标 `"0"…`，路由里显示 `0`、
//   请求发 `model:"0"`，上游直接 400。
//
// ⚠⚠ **用户在 magpie 设置里改过的值优先，插件不许覆盖。**
//   宿主把用户改过的 provider 配置原样传进来（`cfg.provider[PROVIDER]`），
//   我们要做的是「**补齐缺失**」，不是「重置成默认」。这是 _audit/1111 踩过的坑：
//   早版本的 config 钩子是「整体覆盖」，结果是用户每改一次设置，插件重启就把他改的
//   `limit.context` / 开关全冲掉，看起来像「设置存不住」。
//
// 合并规则（逐模型、逐字段）：
//   · 用户有的字段 → 保留用户的（`limit.context` / `limit.output` / `modalities` / `name` …）
//   · 用户没有的字段 → 用默认值补
//   · 默认表里有、用户配置里没有的模型 → 追加（新版本新增模型能自动出现）
//   · 能归一到默认表的旧条目（数字下标 `"0"`… / 旧 id / 展示名）→ 归一成展示名，`apiId` 保留 wire id
//   · 默认表外的手工条目 → **原样保留**（键 / id / name 都不改写成别的模型）
//   · 只有 denylist 明确判死的旧 id 被删除
//
// 边界一句话：**denylist + 其余保留**。默认表（staticModels）是**对外展示目录**，
// 不是上游能力的全集 —— 删掉不在目录里的条目就是误伤用户配置。

import {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  BASE_V1,
  staticModels,
  canonicalModelId,
  displayModelId,
} from "../context.mjs"

/**
 * 明确**不暴露**的旧模型 id（SPEC §2 末段）。
 *
 * 为什么要有这张表：这些 id 在界面上选不到，上游却可能还认；留着它们等于让用户
 * 绕过产品 UI 直接打旧模型，有判定异常的风险。所以它们是唯一的删除依据 ——
 * 只有这里命中的条目会被丢掉，其余未知条目一律原样保留。
 *
 * ⚠ 只有「归一不进默认表」的旧 id 会走到这里：如果某个旧 id 恰好是当前模型的别名，
 *   `matchDefaultKey` 会先命中默认表，条目会被归一成新模型而不是删除（这是对的）。
 */
const UNAVAILABLE_IDS = new Set(["qwen3", "deepseek-reasoner", "kimi-latest", "hunyuan-turbos"])

/**
 * 候选值 → 去掉首尾空白的字符串。
 *
 * ⚠ 手工配置 / 旧版本落盘里常带首尾空白（`"glm-5.3 "`、`" glm-5.3"`）。
 *   **不 trim 就会绕过归一**：`"glm-5.3 "` 落不进默认表，于是走「保留」分支，
 *   以 `glm-5.3` 为键露出来；第二次合并它又能落进默认表 —— 用户看到模型漂移。
 *   所以所有候选值在归一 / 比对 / 当键之前都必须先 trim。
 */
function trimmedText(value) {
  return value === undefined || value === null ? "" : String(value).trim()
}

/** 给定值 → 展示名（旧 id / 别名 / wire id 都能归一；未知原样返回） */
function toDisplayName(value) {
  return displayModelId(canonicalModelId(trimmedText(value)))
}

/** 是否落在不可用 denylist 里（大小写不敏感；按原值判断，避免被别名归一绕开） */
function isUnavailable(value) {
  const text = trimmedText(value)
  if (text === "") return false
  return UNAVAILABLE_IDS.has(text.toLowerCase())
}

/**
 * 在默认表里找一个匹配的键。
 *
 * 依次尝试每个候选值（**先 trim**）：先按 `displayModelId` 直接归一，再经
 * `canonicalModelId` 把旧 id / 别名换成展示名。全部匹配不到 → 返回 undefined
 * （= 不在展示目录里）。
 *
 * @param {Record<string, any>} defaults
 * @param {...unknown} values
 * @returns {string | undefined}
 */
function matchDefaultKey(defaults, ...values) {
  for (const value of values) {
    const key = trimmedText(value)
    if (key === "") continue
    const direct = displayModelId(key)
    if (defaults[direct]) return direct
    const aliased = toDisplayName(key)
    if (defaults[aliased]) return aliased
  }
  return undefined
}

/** 纯数字 = 旧数组下标（能归一进默认表的在上面已经匹配掉了） */
function isBareIndex(value) {
  return value !== undefined && value !== null && /^\d+$/.test(String(value).trim())
}

/**
 * 从候选值里挑一个能当模型键的：非空、且不是纯数字下标。
 * 越界的纯数字下标没有名字可用，不能拿它当键（否则路由里显示 `9`、上游 400）。
 */
function keepableId(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue
    const text = String(value).trim()
    if (text === "" || isBareIndex(text)) continue
    return text
  }
  return undefined
}

/** 条目是否落在 denylist 里（键 / id / apiId 任一命中） */
function isUnavailableEntry(...values) {
  return values.some((value) => isUnavailable(value))
}

/**
 * 名字归一：缺省、或是旧 id / 别名 → 回落到真实展示名。
 * 用户自己起的普通名字原样保留（不要擅自把人家改的名字换掉）。
 */
function normalizeName(rawName, id) {
  const name = trimmedText(rawName)
  return name === "" || toDisplayName(name) !== name ? id : name
}

/** 合并一个默认表内的模型：用户字段优先，缺的用默认值补；键 / id / name 一律用展示名 */
function mergeModel(userModel, defaultModel, id) {
  const merged = { ...(defaultModel ?? {}), ...(userModel ?? {}) }
  // `id` 放 wire id；旧配置里的 `apiId` 迁移进来，之后不再写 apiId
  merged.id = canonicalModelId(userModel?.apiId ?? userModel?.id ?? defaultModel?.apiId ?? defaultModel?.id ?? id)
  delete merged.apiId
  // name 必须是展示名：缺省 / 旧 id / 别名都回落；用户自定义的真实名字保留
  merged.name = normalizeName(merged.name, id)

  // limit 逐字段合并 —— 只改了 context 的用户不该把 output 也吃掉
  merged.limit = { ...(defaultModel?.limit ?? {}), ...(userModel?.limit ?? {}) }

  // config 形状用 modalities 数组 + tool_call 下划线；用户可能只改了其中一个
  if (userModel?.modalities || defaultModel?.modalities) {
    merged.modalities = { ...(defaultModel?.modalities ?? {}), ...(userModel?.modalities ?? {}) }
  }
  return merged
}

/**
 * 保留一条默认表外的条目：字段一律以用户的为准，只补 `id` / `name` 的缺省。
 *
 * ⚠ 这里**不做**默认值补全 —— 没有默认值可用，凭空补字段就是编造上游能力。
 * ⚠ 这里**不**把 `id` / `name` 归一到别的模型。
 */
function keepModel(userModel, id) {
  const kept = { ...(userModel ?? {}) }
  kept.id = canonicalModelId(userModel?.apiId ?? userModel?.id ?? id)
  delete kept.apiId
  kept.name = normalizeName(kept.name, id)
  return kept
}

/**
 * 合并模型表（denylist 之外一律保留）。
 *
 * @param {Record<string, any>} defaults 插件内置的默认表（对象）
 * @param {Record<string, any> | any[] | undefined} user 宿主里用户改过的表（对象；旧版可能是数组）
 * @returns {Record<string, any>}
 */
export function mergeModels(defaults, user) {
  const base = defaults && typeof defaults === "object" && !Array.isArray(defaults) ? defaults : {}
  const defaultIds = Object.keys(base)
  /** @type {Record<string, any>} */
  const out = {}
  const seen = new Set()

  if (Array.isArray(user)) {
    // 旧版：数组下标就是默认表顺序。按位置认回条目，字段仍用用户的。
    // ⚠ 条目自带可归一的 id（数字下标 / 旧 id / 展示名）→ 用它；否则用位置。
    user.forEach((um, index) => {
      if (!um || typeof um !== "object" || Array.isArray(um)) return
      const positional = defaultIds[index]
      const hasOwnId = um.id !== undefined && um.id !== null && um.id !== ""
      const matched = hasOwnId
        ? matchDefaultKey(base, um.id, um.apiId)
        : positional && base[positional]
          ? positional
          : undefined
      if (matched) {
        // 已经有条目了（用户拿两个键指向同一条，比如 wire id + 别名）→ 叠着合并，
        // 不能直接覆盖：覆盖会让前一个键带的字段凭空消失，用户看到「改一半没生效」
        out[matched] = mergeModel(um, out[matched] ?? base[matched], matched)
        seen.add(matched)
        return
      }
      // 不在展示目录里：只有 denylist 明确判死的才删，其余原样保留
      if (isUnavailableEntry(um.id, um.apiId)) return
      const id = hasOwnId ? keepableId(um.id, um.apiId) : undefined
      if (!id) return // 没有可用的名字（越界纯数字下标）→ 无法保留
      out[id] = keepModel(um, id)
      seen.add(id)
    })
  } else if (user && typeof user === "object") {
    for (const [key, um] of Object.entries(user)) {
      if (!um || typeof um !== "object" || Array.isArray(um)) continue
      // 键可能是展示名 / 旧 id / 别名；都归一成展示名
      const matched = matchDefaultKey(base, key, um.id, um.apiId)
      if (matched) {
        // 同一条被多个键命中 → 叠着合并（理由同上）
        out[matched] = mergeModel(um, out[matched] ?? base[matched], matched)
        seen.add(matched)
        continue
      }
      if (isUnavailableEntry(key, um.id, um.apiId)) continue
      const id = keepableId(key, um.id, um.apiId)
      if (!id) continue
      out[id] = keepModel(um, id)
      seen.add(id)
    }
  }

  // 默认表里有、用户没有的 → 追加（新版本新增的模型能自动出现）
  for (const id of defaultIds) {
    if (!seen.has(id)) out[id] = mergeModel(undefined, base[id], id)
  }
  return out
}

export function configHook() {
  return async (cfg) => {
    // 未登录 / 宿主没给配置时不能炸：这个钩子在「还没装账号」的那一刻也会被调用
    if (!cfg || typeof cfg !== "object") return
    cfg.provider ??= {}
    const existing = cfg.provider[PROVIDER]

    if (!existing || typeof existing !== "object") {
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE_V1,
        models: staticModels(),
      }
      return
    }

    // 已有配置：只补缺，用户改过的优先
    existing.name ??= PROVIDER_NAME
    existing.npm ??= SDK
    existing.api ??= BASE_V1
    existing.models = mergeModels(staticModels(), existing.models)
  }
}

// 供测试 / 排查引用（不是钩子）
export const _internal = { UNAVAILABLE_IDS, toDisplayName, isUnavailable, matchDefaultKey }
