# GemiHook

Magpie 本地插件（npm 包名仍为 `magpie-gemini-shell`）：接管 Gemini Web（`gemini-web`）转发层，带流式守卫、工具调用修复、额度 429 归一化与本地后端自举。

## 功能概览

- 接管 `gemini-web` 供应商的请求转发。
- 思考循环熔断与思考超时（客户端 abort）。
- 工具调用 JSON 双层修复（`tool_calls` 参数与 content 围栏）。
- 连续重复工具调用守卫。
- 账号额度耗尽 `502→429`，以及本地 IP 限流归一化为 `429 ip_slot_full`。后者是后端对每 IP 设的 RPM/RPH 请求槽（默认 80 RPH），不是 Google 账号额度，弹窗会写明缘由与可选项（等待 / 换 IP / 调 `per_ip_rph` / 加代理池）。供应商/账号卡还会多出两行 `本机 IP 槽 RPH/RPM（…）`（如 `1/80 每小时 · 非账号额度`），取自后端 `/admin/api/usage`，以 `aside` 窗口呈现——只上卡片显示、不参与智能路由，也绝不当账号额度。
- 托管 `127.0.0.1:18083` 本地 `gemini-web2api-go` 后端。
- 成对一致性快照只读查询额度（`gemini.db`）。

## 安装

在 Magpie 插件市场搜索 `magpie-gemini-shell` 安装，也可以用本仓库的 Release `.tgz` 或本地路径安装。本仓库对应插件包 `magpie-gemini-shell`，仓库名 GemiHook。

## 首次使用

1. 自动检测或下载固定版本 `gemini-web2api-go`（`4.35.0-magpie.1`，SHA-256 校验），并初始化 `~/.local/share/magpie-gemini-web` 的 config / secrets。
2. 无痕窗口打开 gemini.google.com → F12 → Network，复制 gemini.google.com 请求的完整 cookie 行（必须含 OSID），粘贴回 Magpie 一键登录；或连接已有后端（地址 + key）。
3. 选择模型，开始对话。

已有原版 `magpie-gemini-web` 安装时，账号池原样复用，不覆盖。

## 配置项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `baseURL` | `http://127.0.0.1:18083/v1` | 本地 OpenAI 兼容端点 |
| `manageBackend` | `true` | 是否托管拉起 18083 后端 |
| `backendDataDir` | `~/.local/share/magpie-gemini-web` | 后端数据目录；已有安装只读复用 |
| `runtimeDir` | `.local` | 插件运行态目录（pid 与锁） |
| `thinkingTimeoutMs` | `90000` | 思考超时毫秒，范围 5000–600000 |
| `requestTimeoutMs` | `180000` | 请求超时毫秒，范围 10000–600000 |
| `loopDetect` | `true` | 是否检测思考循环 |
| `loopWindowLines` | `12` | 滑动窗口行数，范围 4–64 |
| `loopRepeatThreshold` | `4` | 窗口内重复触发阈值，范围 2–20 |
| `repairToolJson` | `true` | 是否修复工具调用 JSON |
| `maxRepeatToolCalls` | `3` | 连续相同调用上限，范围 1–20 |
| `defaultEffort` | `""` | 默认 reasoning effort：空 / low / medium / high |
| `stripCitations` | `true` | 剥离引用标记 |
| `allowTools` | `true` | 允许 tools；为 false 且请求带 tools 时返回 400 |
| `allowImages` | `true` | 允许图片；为 false 且请求带图片时返回 400 |
| `ipSlotFullRetryAfterMs` | `900000` | 上游 429 ip_slot_full 的 Retry-After 缺失或非法时的回退（15 分钟） |

## 开发 / 自检

```bash
make check          # scaffold 校验 + 11 组单测 + field-verify
npm test            # 仅单测
npm run field-verify
```

Node.js `>=22`，零第三方运行时依赖。

## 已知局限

- 无原生 Function Calling，只能做输出修复与连续重复拦截。
- 无服务端 thinking budget；循环熔断是客户端 abort，上游仍可能消耗本次额度。

## 安全说明

Cookie 只存在本机 `~/.local/share/magpie-gemini-web`，不外传。错误日志脱敏，不含 cookie、apiKey 或 adminToken。`gemini.db` 只通过成对一致性快照只读查询，不写入宿主机数据目录。

## 致谢

inspired by / 参考原版 `magpie-gemini-web`（MIT）。

[![Powered by Alma](https://alma.now/badge.svg)](https://alma.now)
