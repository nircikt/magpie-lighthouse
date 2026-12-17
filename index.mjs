// 腾讯云 Lighthouse AI（轻量应用服务器内置 AI 助手）的 magpie provider 插件
//
// 这个文件只做**装配**：钩子实现全在 src/ 里。改哪一块就去看哪个文件。
//
//   ① config          src/hooks/config.mjs    声明 provider + 静态模型表（只补缺，不覆盖用户配置）
//   ② auth.methods    src/hooks/methods.mjs   微信扫码 / 控制台 cookie / 本机导入
//   ③ auth.refresh    src/hooks/refresh.mjs   OAuth 续期（合并语义）
//   ④ auth.loader     src/hooks/loader.mjs    请求翻译 + SSE 翻译 + 错误分流 + 节流
//   ⑤ auth.usage      src/hooks/usage.mjs     hunyuan_ai 额度
//   ⑥ provider.models src/hooks/models.mjs    静态注册表（上游没有模型接口）
//
// ═══ 三条铁律 ═══════════════════════════════════════════════════════
//   1. config.models 必须有内容 —— 未登录也要有，否则显示 "0 models"
//   2. 登录方法立刻返回 —— 等用户放在回调里
//   3. refresh 返回的是**合并**语义 —— 只给新字段会覆盖旧的
//
// ═══ 上游 ═══════════════════════════════════════════════════════════
//   对话  POST https://lightai.cloud.tencent.com/assistant/chat?name=lighthouse&mode=0
//   额度  POST https://api.orcaterm.cloud.tencent.com/cgi/api?action=DescribeUserBillingStatus
//         （产品侧域名，lighthouse 是否有自己的域名未实测 —— 见 README「已知边界」）
//   ⚠ 鉴权只认 控制台 uin + skey；HTTP 状态码恒 200，错误在 body 的 code 里
//
// 非官方插件：上游是未公开接口，边界见 README「已知边界」。
// 独立实现：协议层与实测结论见 CHANGELOG。

import { configHook } from "./src/hooks/config.mjs"
import { authHooks } from "./src/auth.mjs"
import { modelsHook } from "./src/hooks/models.mjs"
import { PROVIDER } from "./src/context.mjs"

export const LighthouseAuthPlugin = async (input, options) => {
  return {
    config: configHook(),
    auth: authHooks(input, options),

    provider: {
      id: PROVIDER,
      models: modelsHook(),
    },
  }
}

