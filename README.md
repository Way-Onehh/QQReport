# QQReport

把 Claude Code 会话接进 QQ：会话停止、等待输入、需要授权时用 QQ 机器人通知你；你可以在手机上**直接回复当前会话**（用 `!use` 切换，也可以带 `#会话id` 指定），消息会被注入回对应的 Claude Code 会话，插件自己回一条"已收到"（不经过 AI）。

- 插件形态：Claude Code 插件（hooks + slash command + skill）+ 常驻本机桥接进程
- QQ 接入：QQ 官方开放平台机器人（AppID / AppSecret + WebSocket 网关），**仅支持机器人私聊开发者本人（C2C）**
- 依赖：Node.js ≥ 22（零 npm 依赖）

---

## 能做什么

| 场景 | 行为 |
| --- | --- |
| 值守模式（watch） | 推送完整回复并按手机 QQ 宽度换行，手机回复即注入会话继续工作 |
| 开发模式（dev） | 同上，并可选附带屏幕截图 |
| 会话上线通知 | 会话启动时主动私聊你，带上 `#a1b2c3d4` 和切换提示 |
| 当前会话 | `!use <id>` 切换后，直接发内容即可；`#<id> <内容>` 仍可指定会话 |
| 注入方式 | `pipe`：终端带跨会话外壳；`keys`：等同键盘输入，无外壳且斜杠命令可用 |
| 插件级回执 | 合法回复立刻由桥接回 `✅ 已收到`，不消耗模型 |
| 授权提醒 | Claude 请求工具许可时推送提醒（授权对话框仍需在终端确认） |
| `/btw` | 以"旁路问题"的形式注入，不打断主任务 |
| 截图 | 可选，把终端/屏幕截图随通知发到 QQ（默认关闭） |

---

## 原理与限制（必读）

### 它是怎么把消息送进会话的

Claude Code 本机为每个会话暴露一个命名管道（`CLAUDE_CODE_MESSAGING_SOCKET` + `CLAUDE_CODE_MESSAGING_TOKEN`，由 hooks 继承）。QQReport 的 hooks 在会话启动时把这个管道注册给本机桥接；你在 QQ 回复时，桥接通过这个管道发送：

```
{"type":"auth","token":"..."}
{"type":"user","message":{"role":"user","content":"..."}}
```

### 为什么不用官方 `--channels`

Claude Code 的 `--channels`（官方 Telegram/Discord 插件使用的 MCP 频道）在**第三方模型提供商**下被禁用（本机 `ANTHROPIC_BASE_URL` 指向非 Anthropic 端点时会提示 `Channels are not available on third-party providers`）。因此本插件改用本地会话消息管道或键盘注入。

### 注入方式：pipe / keys

- `pipe`（默认）：走 Claude Code 的会话消息管道。终端里会显示 `Another Claude session sent a message` 外壳；斜杠命令不会执行（桥接会提示）。
- `keys`：桥接把文字以键盘输入打进目标会话的控制台，等同你本人打字——没有外壳、其他会话没有路径进来，`/model`、`/effort`、`/btw` 等命令会真正执行。`/context`、`/cost` 这类本地命令不会触发模型回合，桥接会从会话 transcript 读取它们的输出并转回 QQ（自动去掉 ANSI 颜色和装饰条）。
  - 交互式命令（`/rewind`、裸 `/model`、`/config`、`/resume` 等）需要在终端里操作选择界面，手机无法完成；桥接会拦截并提示，不会把终端留在选择模式。带参数的 `/model <名字>`、`/effort <级别>` 可以直接用。
  - 要求：会话是本机带 Win32 控制台的 CLI（Windows Terminal / conhost 可用；VS Code 内置终端、桌面版可能不可用）。
  - 终端在等待授权时暂停注入；注入失败可自动回退到 pipe（`injectFallback`）。

### 已知限制

1. **身份标记（仅 pipe 模式）**：经消息管道注入的内容会被 Claude Code 标记为"来自另一个 Claude 会话"。插件会在正文前加上来源说明（`【QQReport】开发者通过 QQ 发来消息…`），实测模型会按开发者指令执行，但不同模型/系统提示下可能更谨慎。`keys` 模式是真实键盘输入，没有这个外壳。
2. **终端命令（仅 pipe 模式）**：`/model`、`/effort`、`/clear`、`/compact`、`/status` 等只存在于 TUI 的命令无法经消息管道执行；桥接会直接告诉你"请在终端操作"。`keys` 模式下这些命令会真正执行。
3. **授权对话框不能远程点**：工具许可提醒可以推到 QQ，但必须在电脑终端上确认；QQ 回复会作为普通消息排队。
4. **值守会话不会自动变成可远程执行**：远程注入只对你本机启动、且仍存活的 CLI 会话有效；`SessionEnd` 后会话标记为离线。
5. **QQ 主动消息配额**：QQ 官方机器人对"主动消息"有限额。桥接会优先使用 5 分钟内的被动回复（`msg_id`），超出窗口才发主动消息；配额用尽时发送会失败并记录日志。
6. **会话消息管道是 Claude Code 的内部机制**：版本升级可能改变行为；插件失败时会安静降级（只通知、不注入）。

---

## 安装与配置

### 1. 准备 QQ 机器人

1. 到 [QQ 开放平台](https://q.qq.com) 创建机器人，记录 **AppID** / **AppSecret**。
2. 把机器人加入沙箱环境，用**你自己的 QQ 账号私聊它**（默认用法就是由机器人直接私聊你）。
3. 确认机器人已开通单聊（C2C）消息能力。

### 2. 配置本机

```powershell
cd C:\Users\zwsoft\QQReport
node plugin\bin\qqreport.mjs setup
```

按提示填写 AppID、AppSecret、默认模式（`watch` / `dev`）。配置写入：

```
~/.claude/qqreport/config.json
```

### 3. 启用插件

二选一：

**A. 本地 marketplace 安装（推荐）**

```text
/plugin marketplace add C:\Users\zwsoft\QQReport
/plugin install qqreport@qqreport-local
```

重启会话后 hooks 生效。

**B. 直接用插件目录启动**

```powershell
node plugin\bin\qqreport.mjs run
```

（等价于 `claude --plugin-dir <插件目录>`；适合开发调试。）

### 4. 绑定开发者（默认自动）

机器人只有收到过你的私聊消息后才知道你的 openid。默认情况下，**你第一次私聊机器人任意内容，它就会自动把你绑定为唯一开发者**，之后只处理你的消息，不需要配对码：

```
（QQ 私聊）你好
→ ✅ 已自动绑定你为开发者（唯一用户）。
```

如果你希望更严格（例如机器人可能被陌生人触达），把 `config.json` 里的 `autoPairFirstUser` 设为 `false`，再手动配对：

```powershell
node plugin\bin\qqreport.mjs pair
```

终端显示 6 位配对码后，在 QQ 私聊里发送 `!pair <配对码>` 即可。

### 5. 开始使用

正常启动 Claude Code 即可（插件已安装）。会话上线时 QQ 会收到：

```
【上线】#a1b2c3d4 my-project 14:20
已设为当前会话，直接发消息即可。
切换会话：!use <id>；查看：!sessions
```

会话停止后（完整回复；QQ 会按气泡宽度自行换行）：

```
【值守】#a1b2c3d4 已完成 · my-project

修好了登录接口，测试通过。顺便补了三个边界用例，现在全部通过。

直接回复即可
```

手机直接回复（不用带 id）：

```
请顺手把文档补上
```

桥接会立刻回：

```
✅ 已收到 → #a1b2c3d4（14:23:05）
```

然后消息被注入会话，Claude 继续工作；结束后再次推送结果。

### 会话切换

- 会话上线时，如果当前没有在线会话，会自动设为当前会话。
- 已有当前会话时，新会话不会抢占；QQ 会告诉你新 id，用 `!use #<id>` 切换。
- `!sessions` 里 `*` 标记当前会话；`!use` 查看当前会话。
- 纯内容发给当前会话；`#<id> <内容>` 指定会话并切换过去。

---

## QQ 指令

| 指令 | 作用 |
| --- | --- |
| （不带 id）内容 | 发给当前会话 |
| `#<id> <内容>` | 指定会话发送（并切换过去） |
| `#<id>` | 查看该会话状态 |
| `!use <id>` | 切换当前会话 |
| `!use` | 查看当前会话 |
| `!sessions` | 列出会话（`*` 为当前会话） |
| `#<id> !mode watch\|dev` | 切换该会话模式 |
| `#<id> !status` | 会话详情 |
| `#<id> /btw <问题>` | 旁路提问（不打断主任务） |
| `#<id> /<其他命令>` | 原样转达（终端命令无法执行，桥接会提示） |
| `!mode watch\|dev` | 当前会话模式（无在线会话时设默认） |
| `!pair <配对码>` | 配对（仅在本机生成过配对码时有效） |
| `!ping` / `!help` | 心跳 / 帮助 |

---

## 模式说明

- **watch（值守）**：推送完整回复，不附带截图。
- **dev（开发）**：同样推送完整回复，可选附带屏幕截图。

两种模式都会把 Claude 的 Markdown 转成纯文本；换行交给 QQ 按气泡宽度自动处理。

模式按会话保存：有当前会话时 `!mode` 直接切换它，也可以 `#<id> !mode`；新会话使用配置里的 `defaultMode`。

---

## 截图（可选）

`qqreport setup` 里可以选 `console` 或 `screen`，也可以改 `config.json` 的 `screenshot`：

- `off`（默认）：不截图
- `console`：抓取会话所在控制台窗口（Windows Terminal 下可能退化为全屏）
- `screen`：抓取整个虚拟屏幕

截图由 Stop hook 在本机生成，仅在 **dev 模式**下随通知发送。请注意屏幕可能包含敏感信息，默认关闭。

---

## 配置参考

`~/.claude/qqreport/config.json`：

```json
{
  "appId": "你的 AppID",
  "clientSecret": "你的 AppSecret",
  "defaultMode": "watch",
  "autoPairFirstUser": true,
  "notifyOnSessionStart": true,
  "injectMode": "pipe",
  "injectFallback": true,
  "allowedUsers": ["QQ openid"],
  "bridgePort": 47653,
  "screenshot": "off",
  "injectProvenance": true,
  "qq": {
    "apiBase": "https://api.sgroup.qq.com",
    "tokenUrl": "https://bots.qq.com/app/getAppAccessToken",
    "intents": 33554432,
    "mock": false
  }
}
```

- `autoPairFirstUser`：默认 `true`，第一条私聊消息的发送者自动成为开发者；设为 `false` 后用 `qqreport pair` 手动配对。
- `notifyOnSessionStart`：默认 `true`，会话上线时主动私聊你它的 id（QQ 主动消息有配额，可关闭）。
- `injectMode`：`pipe`（默认，终端带跨会话外壳）或 `keys`（键盘注入，无外壳、命令可用，需真实控制台）。
- `injectFallback`：keys 失败时是否自动回退到 pipe（默认 `true`）。
- `allowedUsers`：自动绑定/配对写入，只有这些 QQ 用户的私聊消息会被处理。
- `mock: true` 时不连 QQ，用于本地测试。
- 桥接只监听 `127.0.0.1`，所有 API 需要 `~/.claude/qqreport/bridge.key`。

---

## 故障排查

| 现象 | 排查 |
| --- | --- |
| 收不到通知 | `qqreport status` 看桥接是否在跑；`qqreport logs` 看日志；确认插件已启用（`claude --debug` 看 hooks） |
| 回复提示"不可注入" | 会话已结束，或不是本机 CLI 会话；确认会话仍在运行 |
| 提示"无效的会话 id" | `!sessions` 查看正确 id；id 是会话 UUID 的前 8 位十六进制 |
| 桥接起不来 | 端口被占用会直接退出；换个 `bridgePort` 或 `qqreport bridge --stop` |
| QQ 发送失败/配额 | 查看 `bridge.log` 里的 QQ 返回码；尽量在 5 分钟内回复以走被动消息 |
| 模型不理会注入 | 这是消息管道"跨会话"标记导致的；确认插件已加载（`【QQReport】` 前缀存在），必要时在终端继续 |

常用命令：

```powershell
node plugin\bin\qqreport.mjs status
node plugin\bin\qqreport.mjs sessions
node plugin\bin\qqreport.mjs bridge --stop
node plugin\bin\qqreport.mjs logs
```

---

## 本地 mock 自测

不需要 QQ 凭据即可走通"会话注册 → 通知 → 手机回复 → 注入"：

```json
// ~/.claude/qqreport/config.json（或临时 CLAUDE_CONFIG_DIR）
{ "qq": { "mock": true }, "allowedUsers": ["dev-user"], "defaultMode": "dev" }
```

```powershell
node plugin\bin\qqreport.mjs sim "#a1b2c3d4 你好"
node plugin\bin\qqreport.mjs outbox
```

`test/mock-e2e.mjs` 会启动一个真实的无头 Claude 会话、加载插件 hooks、模拟 QQ 入站消息并校验注入结果。

---

## 目录结构

```
QQReport/
  .claude-plugin/marketplace.json   本地 marketplace
  plugin/
    .claude-plugin/plugin.json
    hooks/hooks.json                 SessionStart / Stop / Notification / SessionEnd
    hooks/hook.mjs                   事件上报（读取会话消息管道 token）
    hooks/capture.ps1                可选截图
    lib/common.mjs                   配置、桥接发现、HTTP
    bridge/bridge.mjs                桥接守护进程（127.0.0.1 API）
    bridge/qq.mjs                    QQ 官方 API 客户端（含 mock）
    bridge/gateway.mjs               QQ WebSocket 网关
    bridge/router.mjs                指令解析 / 会话路由 / 注入
    bridge/inject.mjs                会话消息管道注入
    bridge/notify.mjs                通知格式化
    bridge/store.mjs                 会话注册表
    bin/qqreport.mjs                 CLI
    commands/status.md               /qqreport:status
    skills/qqreport/SKILL.md         让模型理解 QQ 消息来源与安全边界
  test/mock-e2e.mjs
```

---

## 安全

- 只接受已绑定开发者的私聊指令；默认首条私聊自动绑定，严格模式下配对码只在本机终端生成、10 分钟有效。
- 桥接只监听回环地址，所有写操作要求本地 `bridge.key`。
- 日志不记录会话 token。
- QQ 消息无法修改配置、白名单或权限设置（模型侧也有对应 skill 约束）。
- 截图默认关闭；开启后屏幕内容会发送到 QQ。
