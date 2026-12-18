## 0.2.12 — 2026-12-18

**第六轮：账号身份、登录耗时、跨进程状态与产品项收口**

- OAuth 缺 userId 时 uid 改为凭据哈希（不再固定 `lighthouse-oauth`，避免两个账号互相覆盖）。
- 控制台扫码拿到 uin+skey 立即返回 cookie；`mintGraceMs` 默认 0（需要复测��显式 >0）。
- “导入”改 `about:blank`，只为读 profile cookie，不再加载终端页。
- `sessions.json` / `net-state.json` 写入加跨进程同步锁（`src/lock.mjs`），冷启动并发不再丢条目。
- 新增 `LIGHTHOUSE_TTFB_MS` / `LIGHTHOUSE_IDLE_MS` / `LIGHTHOUSE_UA`。
- 状态目录本身 `0700`（POSIX）；Windows profile 仍用 icacls。
- 扫码页 `authorize()` 真正立刻返回：微信 config 由页面 `/config` 懒加载（离线测试验证）。
- Rainbow 未知模型只做候选发现并写调试日志，不自动入目录（能力未验证不路由）。
- probe 第 3 步标注为历史参考；verify-release 打包门支持 `bun pm pack` 回退。
- CI Bun job 保持非阻塞（本机无 Bun，无法发布前验证兼容度；等 CI 连续绿后再收紧）。

## 0.2.11 — 2026-12-18

**第五轮：取消残角、权限、usage 默认与诊断工具**

- 粘贴凭据/导入路径的 `callback` 透传 signal；`consoleScan` 已有 signal，两条登录路径都能真正取消。
- 浏览器 profile 目录 `0700`（Windows best-effort `icacls` 只授权当前用户）；debug 日志首次创建 `0600`。
- `startWechatLogin` 重试 3 → 1（每次重试都会生成新 state，白等）。
- 尾部 `ask/review` 信封：保留正文并把 `question/message` 接在后面，不再把 JSON 透给用户。
- `LIGHTHOUSE_USAGE=auto|always|request`；`auto` 对宿主网关（`input.magpie`）默认补 usage 帧。
- 直连 agent `maxSockets` 8 → 2（`maxConcurrency` 是 1）。
- `verify-release` 自动探测装机目录、支持 `--plugin-dir`，新增 `npm pack --dry-run` 内容门。
- `scripts/probe.mjs` 增加 `/quota/getQuota` 探针（旧的 DescribeUserBillingStatus 保留为历史）。
- `check.mjs` 增加运行时断言（429/Retry-After、`limitTotal=0`），不再只做静态扫描。
- CI 增加非阻塞的 Bun 实验 job（宿主是 Bun，node:test 兼容度仍需观察）。

## 0.2.10 — 2026-12-18

**第四轮优化：非流式 429、认证一次性请求、会话落盘与传输细节**

- 非流式 429 现在也会 `penalize` 账号，和流式/HTTP 429 一致。
- `refreshOAuthToken` / `exchangeWechatCode` 显式 `retry:0`：一次性 refreshToken/微信 code 不再自动重放。
- 取消（AbortError）不再触发“换 JWT 失败 → 降级 cookie”，直接向上抛。
- 会话 cid 落盘 `<STATE_DIR>/sessions.json`（24h、512 条、0600），冷启动复用；`LIGHTHOUSE_SESSION_PERSIST=0` 关闭。
- 聊天请求与直连都显式 `accept-encoding: identity`，避免 gzip 破坏 SSE 嗅探。
- 新增 `LIGHTHOUSE_CHAT_URL` 覆盖与真实 node:http fake-host 端到端测试。
- `LIGHTHOUSE_REASONING=request|always|off` 明确 reasoning 透出策略。
- pacer 锁过期 30s、重试 5s；refresh 成功清掉 `fallback`/`note` 降级标记；net/pacer/session 状态文件 `0600`。
- `agentFor` 支持 `input.magpie.option.agent`（模型前缀 > option > 环境变量 > 默认）。
- `src/tests/agent.test.mjs` 移到顶层 `tests/`，不再随 `src/` 打包。

## 0.2.9 — 2026-12-18

**第三轮优化：取消语义、惩罚顺序、资源与安全细节**

- pacer 支持取消信号：客户端在排队期间断开立即返回 499，不再等满 6 秒。
- `failureResponse` 改为 async，429 惩罚（文件 pacer）写完再返回；采纳上游 `Retry-After`（取更大值）。
- 会话 key 改用 `cred.lane`（账号身份），token 续期不再换 cid；修正 context 注释与实现不一致。
- 图片字节数用 base64 公式计算（不再为限额解码整张图）；`estimateTokens` 超长文本采样。
- `LIGHTHOUSE_CONTEXT_TOKENS` 覆盖值被 trim 预算夹住；`max_tokens` 不再做无效夹紧（上游无该字段）。
- debug 日志改 JSONL 异步写；`redactSecrets` 覆盖 JSON 形态的 skey/token/csrfCode。
- 认证：`pickConsoleCreds` 过滤过期 cookie；QR capture 主绑 IPv4 + `::1` best-effort；metadata 不再重复存 skey/p_skey；JWT 降级 cookie 写 `fallback:"cookie"`。
- `index.mjs` 不再导出测试用 `_internal`。
- 新增 `tests/net.test.mjs`（重试次数、per-host 偏好、取消不翻转）与 5 条静态发布探针。

## 0.2.8 — 2026-12-18

**结构拆分（行为不变）**

- `loader.mjs` 从 1045 行拆到 579 行，只保留编排（请求准备、传输、会话、主流程）：
  - `src/hooks/creds.mjs`：cookie/JWT/oauth 分类与鉴权头
  - `src/hooks/response.mjs`：错误分流、头部判型、peek/replay、响应体读取
  - `src/hooks/session.mjs`：conversationId 的 LRU（上限 64 → 512）
- 旧 import 路径保持兼容：`loader.mjs` 继续 re-export `credentialOf` / `authHeaders` /
  `parseCookiePair` / `failureResponse` / `headKind` / `actionOf` / `parseInitBody`。
- `usage.mjs` 改从 `creds.mjs` 取分类器，不再绕 loader。
- 无行为变更；267 项测试、96 项 check 全过。

## 0.2.7 — 2026-12-18

**第二轮优化：跨进程闸门、流中看门狗、认证取消、契约收口**

- pacer 改为跨进程文件闸门（`<stateDir>/pacer.json` + `wx` 锁，5s 残留锁自动清理）；`LIGHTHOUSE_PACER=memory` 可退回内存桶。
- 传输：proxy 路径加「到响应头」预算；`node:https` 空闲超时默认 60s，聊天显式 90s；不 abort 正在生成的长回答。
- SSE：流中 90s 无数据判 504；`event: action` 补发后续 ask/review；`event: error` 兼容更多客户端。
- 上下文声明改为 `min(模型窗口, trim 预算/2)`（默认约 10 万 token），消除“宿主放行、插件静默截断”。
- system 兜底前缀只放前 2k 字符（完整 system 仍在 emphasisPrompt），减少双份 token。
- 认证：QR capture `close()` 立即以 ABORTED 结束；粘贴 session/配置/换票全部透传宿主 signal；`pickSessionValue` 过滤过期与跨域 cookie 并按 `.ai` 优先。
- refreshToken 轮换校验失败时写 `lastRefreshError: REFRESH_TOKEN_ROTATION_REJECTED`，不再假装轮换成功。
- 模型表按新契约收口：`config.models[*].id` 改为 wire id，移除废弃 `apiId`（旧配置里的 apiId 会自动迁移）。
- 额度缓存键改用账号身份（token 续期不再清空缓存）；`limitTotal=0` 增加“未设上限”展示。
- 模型列表先返回缓存/静态快照，倍率后台刷新，GUI 不再等 5s 网络。
- 新增 `scripts/verify-release.mjs`（七项发布门，`--remote` / `--live` 可选）与 `npm run verify-release`。

## 0.2.6 — 2026-12-18

**红队审计后的可靠性修复（传输 / 协议解析 / 请求体 / 额度 / 续期）**

### 传输与重试

- 聊天 POST **不再自动重放**：去掉 loader 的 3 次循环，`httpFetch` 新增 `retry` 选项（chat 传 0）。
  之前最坏 3×3×2 = 18 次同一请求，请求已发出但响应头前 RST 时会重复计费/重复会话。
- `httpFetch` 的 800ms 预算改为始终生效（无宿主 signal 也生效），并支持 `ttfbMs`；DoH 查询同样受预算约束。
- `noteResult` 改为合并写，不再覆盖 DoH 缓存；取消（AbortError）不再翻转传输偏好。
- loader 增加 25s 首字节预算；`peekBody` 不再把取消吞成“空响应”（499 与 502 分开）。
- 流式首帧就是错误信封时（`: {"code":429}`），在返回 200 之前分流成 429/401。
- HTML 登录页映射为 401 + `X-Magpie-Sign-In: expired`；其它 HTML 仍 502。
- 裸 HTTP 429 也会 penalize 并带 `Retry-After`。

### SSE / 协议解析

- 改成标准 SSE 事件解析：空行分隔、多行 `data:` 用 `\n` 拼接、`event/id/retry` 字段、CRLF/CR 都认。
- 未终止事件 4MiB 硬上限；`buf` 增量扫描，去掉每个 chunk 从 0 重扫的 O(n²)。
- 正文开始后出现 HTML/纯文本/错误信封不再静默吞掉；首字节后错误改为 SSE error 帧 + `[DONE]`。
- `[ABORTED]` 标 `finish_reason:"length"`，不再伪装 `stop`；`[DONE]` 后停止消费。
- 取消会直接 `reader.cancel()` 上游，不再等下一块。
- 信封只在带 `taskCompletion` 时剥；普通 `{"action":"restart"}` 不再被误删；整段替换时不再丢第一个字；围栏最多按住 256 字符。
- `ask/review` 信封取出问题文本；`reasoning` 只在请求显式要求时透出，不再把思考兜底成答案。
- usage：优先用上游上报；没有才估算，prompt 不再恒 0；非流式也返回 usage。

### 请求体 / 模型

- 本轮提问跳过空 user 与 harness 注入的 `<system-reminder>`；空 tool 结果保留 `(empty)`。
- 只有 assistant 结尾时给“继续”占位；只有 system 时补兜底提示。
- system 16k 预算 + 输入硬预算（`LIGHTHOUSE_TRIM_CHARS` 与 body 层统一），全 system/单条超长不再绕过裁剪。
- tool_calls 参数对象用 `JSON.stringify`，带上 call id；裁剪改为单次扫描（O(n)）。
- 图片：`image/jpg` 归一为 jpeg、必须显式 `;base64`、按字节哈希去重、非视觉模型不再看到 `[image]`。
- 思考开关支持请求侧 `reasoning_effort:"none"` / `thinking:false`；模型表 `capabilities.output` 补齐五类布尔，provider 顶层补 `toolcall:false`。
- 倍率读取加 10 分钟缓存 + 失败 60s + 单飞 + stale-on-error。
- `max_tokens` 不再假装生效（上游没有该字段），README 写明边界。

### 账号 / 续期 / 额度

- `refresh` 增加同账号单飞，避免一次性 refreshToken 被并发双消费。
- JWT 仍有效时续期被拒一律 `kept`（不再区分有无长效凭据），成功续期清掉旧的 `signIn:"kept"` 与 `lastRefreshError`。
- 续期 guard 45 分钟（> 宿主 lead 上限 40 分钟），错误文本统一 `redactSecrets`（URL 查询串 / cookie / JWT / csrfCode）。
- loader 对残缺 cookie 不再猜成 Bearer；cookie 必须 uin+skey 成对。
- `pluginOptions()` 读对 package.json；`REFRESH_TOKEN_RE` 支持大写 UUID / 7–10 位计数 / 40–44 尾。
- 额度缓存 60s/5s + 单飞；`limitTotal=0` 不再输出 `used:0`（省略百分比）；失败返回 `signIn:"kept"`；unmapped 先认业务码。

### 工具桥

**删除工具桥（`LIGHTHOUSE_TOOLS_BRIDGE` / `X-OrcaTerm-Bridge` / `X-OrcaTerm-Unsupported-Tools`）**

原因：上游不执行客户端工具，原桥接只把「Bash → execute_command」之类的映射写进
`emphasisPrompt`，输出侧没有任何把上游原生工具信封回译成 `tool_calls` 的实现；同时模型表
声明 `toolcall: false`。结果是「告诉模型可以调，但没有执行层」，客户端传 `tools` 只会污染
提示词。现在客户端传入的 `tools` 一律忽略，不注入提示词、不透出桥接头。

- 移除 `src/context.mjs` 的 `TOOLS_BRIDGE`；`loader` 的 `bridgeLevel` / `bridgePlan` /
  `toolPrompt` / `X-OrcaTerm-Bridge` 响应头全部删除
- `toUpstreamBody()` 的 `emphasisPrompt` 只放 system；误传 `toolPrompt` 也会被忽略
- 文档与自检同步：`docs/REFERENCE.md` 删除桥接表/环境变量/边界条目，`scripts/check.mjs`
  增加「桥接头不得回归」断言
- 测试同步：原工具桥用例改为「tools 忽略 + 无桥接头」回归

## 0.2.5 — 2026-12-16

- 修正 Magpie 额度窗口契约：`used` 是百分比、`amount` 是实际积分用量，避免将已用积分误当百分比导致余额显示为 0。
- 补充从旧 Free 名称升级后的模型恢复命令。

## 0.2.4 — 2026-12-16

- 移除模型展示名的 `Free` 后缀；旧名称保留为兼容别名，现有路由可继续使用。
- 接入官方 `/quota/getQuota`，显示真实积分、余额与北京时间的月度重置时间，保留小数精度。
- 区分 Lighthouse 独立额度与 OrcaTerm 参考积分：未配置的 Lighthouse 业务显示“未公布独立额度”；OrcaTerm 参考卡不参与 Lighthouse 路由。异常只显示未知，不编造余额。
- 从官方 Rainbow 模型配置刷新 `priceRate`，保留已核实的正倍率快照；停用模型的隐藏零倍率不再误报为无消耗。
- 根据官方 2026-12-09 公告记录普通版 1,000 / 专业版 3,000 积分月度规则。未证明 Lighthouse 与 OrcaTerm 共用积分池，不再作此承诺。
- 精简 README 与插件介绍，历史协议说明移至 `docs/REFERENCE.md`；仓库与安装链接改为 `nircikt`。

## 0.2.3 — 2026-12-14

**显示名改成 `lighthouse`**

卡片标题从「腾讯云 Lighthouse AI TENCENT」改为 **`lighthouse`**，与 provider id 完全一致
（用户要求）。`package.json` 的 `magpie.name`、`registry-entry.json` 的 `name`、
`src/context.mjs` 的 `PROVIDER_NAME` 三处同步；包名 `magpie-lighthouse`、provider id
`lighthouse`、环境变量前缀 `LIGHTHOUSE_`、状态目录与 cid 后缀都不变，**已登录的账号不受影响**。

`scripts/check.mjs` 的显示名断言相应放宽：除 `<中文> <English>` 双语，也接受
「全小写、无空格、与 provider id 相同的短名」，避免为了过检查把名字改回去。

## 0.2.2 — 2026-12-14

**根治「登录 2 小时就掉」：微信 OAuth 改用官方长效 refreshToken；上游 RST 不再杀宿主**

现象：走「微信扫码登录」的账号，登录后**整 2 小时**（JWT `exp` 一到）就开始报登录失效，
必须重新扫码；控制台 cookie 链路不受影响。

根因（两个 bug 叠加，与 magpie-orcaterm 0.4.12 同源）：

1. `/oauth/wechat/exchange` 请求体只有 `{ code, state }`，**少了 `client: "desktop"`**。
   这是官方桌面客户端的换票字段：少了它上游照样 200，但返回的 `refreshToken` 只是
   accessToken 的副本 —— 2 小时一到，`action=OAuthRefreshToken` 回 `SESSION_EXPIRED`。
   以前据此得出的「上游不支持续期」结论是错的。
2. `methods.mjs` 两处调用 `oauthCreds({ session: r.accessToken })`，把 accessToken 当
   `__Secure-ot_session` 写进 `metadata.ot_session`。续期时它被拿去打
   `OAuthIssueAccessToken` → `VERIFY_USER_FAILED`。

改法：

- exchange 请求体补 `client: "desktop"`，并收下响应里的长效 `refreshToken`
  （形状 `<jti>.<数字>.<43 字符>`）；用 `jti` 校验归属，不配套就丢弃，绝不伪造。
- 新增 `looksLikeRefreshToken(s)` / `refreshTokenFor(refreshToken, accessToken)`（`src/login/wechat.mjs`）。
- `refreshOAuthToken(token, { refreshToken })`：有长效凭据就发 `{ refreshToken }`，
  没有才退回 `{ accessToken }`；上游轮换时吸收新值；错误信息带上 `Error.Code`
  （终局判据只在 Code 里）。
- 续期优先级：长效 `refreshToken` → `ot_session` → accessToken。`sessionOf()` 显式排除
  refreshToken 形状，`refreshTokenOf()` 兼容 `refresh` / `metadata.refreshToken` 两个位置。
- 终局判定收敛到 `FATAL_AUTH_RE`（`NEED_UIN_AND_SKEY` / `VERIFY_*` / `10050000` /
  `SESSION_EXPIRED` / `INVALID_REFRESH_TOKEN`）。老账号（无长效凭据）续期被拒但 JWT
  还没过期时返回 `signIn: "kept"` + `metadata.lastRefreshError`，**不把好账号标成要重登**。
- `fetch` 加最外层 `try/catch`：上游在 SSE 首帧前 RST（`socket hang up` / `ECONNRESET`）
  以前以未处理的 promise 拒绝冒到 Bun 插件宿主（`the plugin host quit: exit status 1`，
  同宿主的其它 provider 一起掉线），现在统一转成 `502 + code: upstream_reset`。
  `debugLog` 提到模块级 —— 写在 `handleChat` 里的话兜底 catch 自己会 `ReferenceError`。

**老账号需要重扫一次**：0.2.1 及以前落库的账号里只有 JWT 副本，没有长效 `refreshToken`，
那条会话在上游侧已回收，无法无损升级。

验证：

- `node --test` → **251/251 通过**（新增 `tests/refreshtoken.test.mjs` 18 条：形状、jti 归属、
  `client: "desktop"`、续期字段、轮换、`kept`/`expired` 分流、RST 不外抛）
- `node scripts/check.mjs` → **通过 96 · 警告 0 · 失败 0**（新增第 ⑨ 组「续期凭据与宿主存活」
  13 条静态断言，含 lead/guard 常量关系）
- `magpie provider test lighthouse` → 见发布说明（真凭据实测）

## 0.2.1 — 2026-12-02

**额度卡片改为「免费」，并修掉一个会让插件宿主崩溃的路径**

现象：`magpie quota` 对本 provider 报 `the plugin host is gone` / `exit status 1`，
卡片显示「剩余额度未知」，**且崩溃后 provider 同时不可用**。

根因：额度接口 `DescribeUserBillingStatus` 走 `node:https` 直连时，响应头已到、读 body 时被
`socket hang up`。这个错误发生在 `directRequest` resolve 之后，`req.on("error")` 监听已被
清理，没人接 → `unhandled 'error'` → 宿主退出。对话接口不触发（它走的是流式读、路径不同）。

改法：`usage` 钩子**不再发任何网络请求**，静态返回 magpie 的 text 窗口
（`{ name, used: 0, remaining: 100, display: "免费 · 10 次/分钟", text: true }`，
与 chatbox-bulk / loomy 的写法一致）。

为什么这是如实的：这四个产品线的 AI 助手本来就是免费功能（套餐 `hunyuan_ai` 1000 次/月，
实测计数长期为 0，真实约束是 10 次/分的限流）。**不编任何数字**：text 窗口不带 `limit` / `unit`，
magpie 不会渲染成进度条。

- 未登录也返回同一窗口（产品事实，不依赖账号状态）
- 不解析凭据（`parseBilling` / `billingHeaders` / `csrfCode` 保留为纯函数，测试照旧）
- `tests/usage.test.mjs` 重写：8 条网络断言 → 6 条契约断言（静态 / 不碰网络 / 不读凭据）

验证：`node --test`、`node scripts/check.mjs` 全绿；`magpie quota` 不再报 host gone。

## 0.2.0 — 2026-12-02

### 文档

- 安装命令从本地路径改为 `magpie plugin add github:cat-clash/magpie-lighthouse`：本地路径安装的目录会被 magpie 清空（实测事故），且他人 clone 不到
- 新增「同一后端的其他 provider」互链表：四个插件共用 lightai 后端与额度池，可同时安装


**新增：四个产品线入口（agent 维度）**

对照实验推翻了一个旧判断：`服务繁忙` 是「查不到 agent」的通用回答（瞎编的名字也这么答），
不能当「产品线存在但未激活」的证据。据此重扫 92 个候选名，确认 lightai 后端只有 4 个可用 agent：

| `name=` | 产品 | 实测 |
|---|---|---|
| `lighthouse` | 轻量应用服务器（主产品线） | 真实正文 |
| `orcaterm` | 遨驰终端 | 真实正文 |
| `cvm` | 云服务器 | 真实正文 |
| `ssl` | SSL 证书 | 真实正文 |

用法（经 magpie 网关）：模型 id 加 agent 前缀 `lighthouse/cvm/kimi-k3` / `lighthouse/ssl/glm-5.3` / `lighthouse/orcaterm/hy3`；
缺省仍是 `lighthouse`。⚠ 网关按 provider/model 切分，裸前缀 `cvm/kimi-k3` 会被当成 provider `cvm` 拒绝；
直连插件才认裸前缀。
会话 id 尾缀随 agent 变；额度是账号级单池（4 入口共享 1000 次/月），切入口不省额度，
但限流撞墙时换入口能立刻再打。

实现要点：

- `context.mjs` 新增 `AGENTS` / `DEFAULT_AGENT` / `splitAgentModel()` / `agentFor()` / `chatUrlFor()`
- `loader.mjs` 的 agent 从**原始** model 解析（`prepareChat` 会剥掉前缀，顺序反了就永远命中默认）
- 会话按 `<账号>:<agent>:<session>` 分桶，不同入口不串上下文
- `LIGHTHOUSE_AGENT` 环境变量全局覆盖（README 6.5 节 + 第 7 节表格）
- mock 端到端验证：4 个前缀各自路由到正确的 `name=`、`cid` 尾缀、归一模型 id

## 0.1.1 — 2026-12-02

**`kimi-k3` 澄清：不是不可用，是连接层抖动**

0.1.0 发布时把它标成「未验证，可能不可用」——依据是两次探测都 `fetch failed`。0.1.1 复测推翻了那个判断：

| 探测 | 结果 |
|---|---|
| `name=lighthouse` + `kimi-k3` 第 1 次 | ✅ 真实正文 7.8s |
| 同账号 `name=orcaterm` 对照组 | ✅ 真实正文 13.5s |
| `name=lighthouse` + `kimi-k3` 第 2 次 | ✅ 真实正文 30.7s |
| `name=lighthouse` + `kimi-k3` 第 3 次 | ✅ 真实正文 22.6s |

**结论：9 个模型全部可用。** 当初的 `fetch failed` 只说明「这次没连上」，不说明「这条路不存在」。

同步改动：

- README 第 2 节：8 个可用 → **9 个全部可用**，并记录这轮的复测数据与「别把 fetch failed 当不存在」的教训
- README「已知边界」第 1 条：从「未验证」改为「0.1.1 复测确认」
- `check.mjs` 的断言**反向**：从「README 必须标未验证」改为「提到 kimi-k3 的行不许再有未验证标注」
  —— 文档比实测保守同样是漂移，一样会误导人

验证：`node --test` 225/225、`node scripts/check.mjs` 83/83。

# 变更历史

本仓库是独立实现，版本号从 `0.1.0` 起。
协议层结论（SSE 三套正文、429 信封、直连传输）的来源与实测记录见各版本条目，
不复制任何其他仓库的文档 —— 实测结论只在对应的产品线下有效。

---

## 0.1.0 — 2026-12-02

**初始版本：腾讯云 lightai 共用后端的 `lighthouse` 产品线独立 provider 插件。**

背景：腾讯云的 AI 对话后端是**多产品共用**的一个端点 ——
`POST https://lightai.cloud.tencent.com/assistant/chat?name=<产品线>&mode=0&csrfCode=<djb2(skey)>&sseresume=true`。
`name=orcaterm` 是遨驰终端，`name=lighthouse` 是轻量应用服务器（实测返回真实 SSE 正文）。
鉴权、请求体、SSE 帧、模型目录（`TokenHub/*` + `Hunyuan3/*`）两边一致，所以这是一次
**身份改造**，不是重写协议。

### 改了什么

- **产品线参数**：`CHAT_URL` 的 `name=orcaterm` → `name=lighthouse`；
  `newConversationId()` 的后缀 `-orcaterm` → `-lighthouse`（后缀与 `name=` 必须指向同一产品线，
  服务端靠它归集会话配额与风控）。
- **身份**：npm 包名 `magpie-lighthouse`；provider id `lighthouse`；
  卡片显示名「腾讯云 Lighthouse AI TENCENT」；入口导出函数 `LighthouseAuthPlugin`。
- **环境变量前缀**：`ORCATERM_*` → `LIGHTHOUSE_*`（共 10 个：`TOOLS_BRIDGE` / `MIN_INTERVAL_MS` /
  `REFRESH_LEAD_MS` / `TRANSPORT` / `DIRECT_FETCH` / `CONTEXT_TOKENS` / `LOGIN_MODE` /
  `STATE_DIR` / `TRIM_CHARS` / `DEBUG_FILE`）。
- **运行时状态目录**：`~/.magpie-orcaterm` → `~/.magpie-lighthouse`（传输偏好、DNS 缓存、
  隔离浏览器 profile 都在这里，两个插件同时装时互不覆盖）。
- **账号身份**：`uid` 前缀 `uin:<uin>` → `lighthouse:uin:<uin>`；账号展示名 `OrcaTerm·…` →
  `Lighthouse AI·…`。理由是 `uid` 是宿主认账号的主键：两个插件共用一个控制台账号时，
  同前缀会让它们互相盖掉。
- **错误前缀**：`OrcaTerm:` → `Lighthouse AI:`（两个前缀都认，不会叠成两串）。
- **占位 apiKey**：`"orcaterm"` → `"lighthouse"`（上游不读它，但宿主契约要求非空）。
- **文档**：`README.md` / `registry-entry.json` 按 lighthouse 重写；`CHANGELOG.md` 重写；
  **删除 `SPEC.md` 与 `INTEGRATION.md`** —— 那两份是 orcaterm 时期的设计文档，
  留着会被当成当前产品线的结论。源码注释里的 `SPEC §n` 引用保留为出处编号，README 第 11 节说明了这一点。
- **自检**：`scripts/check.mjs` 的 provider id / 包名 / env 前缀 / registry providers 断言同步；
  原来那段「五个参考反代仓库清单」（`lyp0709` / `hey7195` / `ZFXing-lite` / `JoneMini` / `hg1048596-pixel`）
  删掉 —— 那是 orcaterm 时期对别的产品线做考古的索引，本仓库没沿用它们的代码；
  改为两条真正影响用户的断言：**文档不出现「承袭自其他仓库」的自称**、**`kimi-k3` 的「未验证」标注在不在**。

### 刻意没改（并说明原因）

- **`x-orcaterm-*` 响应头名**（`X-OrcaTerm-Action` / `-Bridge` / `-Unsupported-Tools`）：
  它读的是上游回的 `x-orcaterm-action`，是共用后端的头名，不是本插件标识。改名要同步
  `src/wire.mjs`、`src/hooks/loader.mjs` 与一批测试，收益为零（客户端本来就靠这两个名字兼容）。
- **`csrfCode` 算法、SSE 三套正文解析、错误信封判定、图片/`files[]` 信封、节流与直连传输**：
  协议层原样沿用。
- **额度 / OAuth 换票域名**（`api.orcaterm.cloud.tencent.com` / `orcaterm.com`）：
  lighthouse 是否有自己的产品域名未实测，猜一个只会让额度静默不可用。
- **模型表 9 条**：模型目录两边一致，删条要同步改 `check.mjs` 的「模型数 = 9」硬断言，
  不如不动；可用性差异写在 README 里。

### 实测（本仓库）

- `node --test --test-force-exit`：225 / 225 通过。
- `node scripts/check.mjs`：全部通过。
- 入口自检：`LighthouseAuthPlugin` 返回 `auth.provider = lighthouse`，`provider.models()` 9 条。
- **`name=lighthouse` 下的模型可用性**（本次发布时的探测，详见 README 第 2 节）：8 个确认出字
  （deepseek-v4-flash / v4.1-flash / v4-pro、glm-5.3 / glm-5.3-flash / glm-5.2、hy3、hy4-preview）；
  **`kimi-k3` 两次探测都是 `fetch failed`，未验证，可能不可用**。
