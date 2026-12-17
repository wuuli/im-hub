# 网页端收发通道设计方案

> 2026-12-14 已定方案。调研参考 lark-twin（17762c9）和 LarkAgentX（d288ef4）的协议事实。真号验证待本人在场授权。

## 决定

- 网页插件随公开 npm 包发布，默认关闭。Windows 用 DPAPI 加密凭据，预留钥匙串接口。熔断后只有本人执行 `message-hub web reset` 才能恢复。
- 网页长连接只提前唤醒官方轮询。轮询负责生成事件、去重和补收。
- 首个用例通过 `web` 传输以本人身份回复两个话题，每条只 @ 一个机器人。官方客户端只读，不申请 `im:message.send_as_user`。`official` 发送留作后续选项。
- 发送默认逐条由本人确认。本人可在配置中按 bot、群和动作授权多个 bot 直接发送。审计原文保留 90 天，之后仅保留正文哈希。

## 背景

本方案面向 `lark-cli` 用户来源。现有 `lark-bot` 来源继续独立运行。

- 用户消息靠 lark-cli 的官方用户授权轮询拿到。每轮先搜「@我」和私聊，再逐个查询监听群和跟踪话题。
- 每轮间隔 60 秒，批次静默等候 75 秒，所以点名从发生到送达约 1～2 分钟。
- 投递有两种方式：Orca Webhook 和 Orca bot 直投。Webhook 只携带消息编号，正文由 bot 按编号用 lark-cli 读取。
- 用户来源对飞书只读。以本人名义发出的 IM 只起草，由本人自己发。

现在有两个缺口。第一，延迟以分钟计。第二，官方机器人不在某些群里时，bot 没有任何发送途径，只能等本人手动处理。

## 调研：lark-twin 和 LarkAgentX 的做法

lark-twin 的协议层 `larkx/protocol/` 来自 LarkAgentX。两边的生成 schema 文件逐字节相同，lark-twin 在此基础上补了 gzip 帧、按 sid 补拉、逐条转发推送、回复目标判断和 @ 片段。两个仓库都没有许可证文件。

| 方面 | 做法 |
| --- | --- |
| 登录 | 用账号中心的二维码登录：先初始化拿到 token，把 `{"qrlogin":{"token":…}}` 编成二维码，再每 2 秒轮询一次，最多 180 秒。状态码含义：0 成功，1 等待扫码，2 已扫码待确认，3 取消，4 错误，5 过期。也支持手动导入浏览器 cookie。 |
| 凭据 | 保存全部 cookie（其中 `session` 是登录态，`passport_web_did` 作设备号，`swp_csrf_token` 作 CSRF）、从 messenger 页面抓取的 `appKey` 和 `teaAppId`、本人的内部用户 ID，以及保存时间。lark-twin 明文保存这些字段。 |
| 凭据刷新 | 没有刷新令牌，登录态一直有效，直到服务端注销。每次连接都用 cookie 换一张新 ticket，以此探测登录是否还有效。CSRF 可以单独刷新。失效后告警，等人重新扫码。 |
| 长连接握手 | 连接 `wss://msg-frontier.<域名>/ws/v2`，查询参数里带版本号、设备号、ticket 和 `access_key`。`access_key` 是 `"2"+appKey+设备号+固定盐` 的 MD5。连接不带 cookie。 |
| 心跳与确认 | 每 30 秒发一个心跳包（命令号 4）。收到带 sid 的推送，立即回一个确认包（命令号 1）。 |
| 推送类型 | 命令号 6 是新消息推送，内含消息实体和「@我」标记。命令号 6000 只推 sid，需要按 sid 再拉一次。命令号 134 是逐条转发，推送里只有消息 ID，需要按 ID 再拉。另有 JSON 编码的帧，目前只计数。 |
| 解码 | 外层是 Frame，里面是 Packet（可能经过 gzip 压缩），Packet 里再装业务 protobuf。schema 来自飞书网页客户端的 JS 包：用维护脚本下载 300 多个 webpack 分块，抽出 schema 注册表和命令号映射，生成全量 proto 和命令表。 |
| 网关请求 | 向 `/im/gateway/` 发 POST，请求体是 protobuf，请求头带命令号和客户端版本号，并携带 cookie。 |
| 断线补收 | 每 15 分钟补收一轮，长连接重连 5 秒后也会立即补一轮：拉取 feed 里有更新的会话，比较服务端最新 position 和本地记录，按 position 每批 50 条补拉，每轮最多 2000 条。 |
| 发送 | 用 PutMessageRequest（命令号 5）发送，带 `chatId`、随机 `cid`，类型可以是文字、富文本、图片或文件。返回的消息 ID 以 `-` 开头表示服务端拒收。 |
| 回复和话题 | `rootId` 填话题根消息，`parentId` 填直接回复的那条。普通群里回进话题要加 `isReplyInThread`；话题群里加了这个标记反而会被拒收，因为话题群的回复本来就在话题内。 |
| @ | 正文用 AT 元素（userId 加显示名），被 @ 的 ID 还要列进 `atUserIdList`，对方才会收到提醒。转发会把 @ 变成普通文字。 |
| 撤回、转发 | 撤回用 DeleteMessageRequest。转发用 PutTransmitMessageRequest，合并转发用 PutMergeForwardMessageRequest。 |
| 已读 | 按 ID 或 position 拉消息、拉 feed、按 sid 补拉，都不会改变已读状态。发消息会把本人在该会话的已读位置推到最新。回复会让被回复的那条对发送人显示已读。加表情会把别人的消息标为已读。主动上报已读默认关闭。 |
| 频控 | 发送限 10 分钟 20 条，按审计记录计数。长连接断开后 10 秒重连，10 分钟内断 3 次就告警。 |

**最大的接入障碍是 ID 体系不同。** 网页协议的会话、消息和用户都用内部数字 ID，和开放平台的 `oc_`、`om_`、`ou_` 不通，两个仓库也都没有做映射。Message Hub 的路由、去重、订阅和下游读正文都依赖开放平台 ID，所以凡是要把网页侧和官方侧对上的地方，都要单独设计映射和校验（见下文「ID 映射」）。

## 设计

### 组件与边界

```text
飞书开放平台 ← lark-cli 轮询 → 按消息编号去重 → 路由与投递 → Orca
                     ↑ hint                         ↑ notify
飞书网页端 → 内置 web 插件（长连接、网关、凭据、限速、熔断）
                     ↑ web 传输
                发送闸门与审计 ← CLI / MCP
```

插件只接收明确提供的能力。路由配置和 Webhook 地址由核心保管。

### 插件接口（公开核心）

`config.local.json` 里新增 `plugins` 字段：

```json
{
  "plugins": [{ "name": "web", "enabled": false, "options": { "receive": false, "send": false } }]
}
```

- **加载**：只有 `enabled: true` 时才动态 import 插件。插件导出 `apiVersion`，核心只接受当前支持的版本，不兼容时在 doctor 里报警告并跳过该插件，轮询照常进行。
- **核心提供给插件的能力**：
  - `hint(kind, target)`：发出唤醒信号。`kind` 可以是 `mentioned`、`direct_message` 或 `chat`；`kind` 为 `chat` 时，`target` 是已绑定的 `oc_` 编号。
  - `notify(type, reason)`：发出新的事件类型 `channel_degraded` 或 `channel_login_expired`，载荷只有 `type`、`channel`、`reason` 和 `time`，按路由投递，用法与现有 `login_expired` 相同。
  - `secrets`：凭据存取，见「凭据」一节。
  - `log`：脱敏日志。
  - `kv(namespace)`：键值存储，放在状态库里。
  - `signal`：停止信号。
  - `lark`：现有的只读 lark-cli 客户端，用于 ID 校验。
- **插件提供给核心的能力**：`start(ctx)` 只在 `run` 守护进程里调用。`doctor(ctx)` 返回检查项。`transports.web` 是可选的发送实现。
- **自动更新**：插件随包更新，候选版本自检离线加载已启用插件并检查 `apiVersion`。

### 收：长连接只做提前唤醒

1. 长连接只在 `run` 守护进程里建立。`--once`、CLI 和 MCP 都不连接。
2. 收到推送（命令号 6，命令号 6000 按 sid 补拉，命令号 134 按 ID 补拉）后，只取以下元数据：内部会话 ID、会话类型、「@我」标记、发送人是否本人、发送时间。正文用完就丢，不写日志，也不落盘。
3. 按以下规则分类：
   - 带「@我」标记 → `hint('mentioned')`。
   - 私聊且不是本人发的 → `hint('direct_message')`。
   - 会话已绑定到某个监听群、订阅或跟踪话题的 `oc_` → `hint('chat', oc_)`。
   - 其余只计数。
4. 核心收到唤醒后，提前开始下一轮轮询，规则如下：
   - 提前轮询与上一轮开始时间至少隔 10 秒，每小时最多 120 次提前轮询。常规轮询沿用原间隔，官方登录失效期间只按原退避周期复查。
   - 搜索接口可能有索引延迟，所以每次唤醒还会在 15 秒后补查一次。
   - 每轮仍受现有 20 次飞书请求的上限约束。
5. **去重与补收**：网页侧不生成事件，所以不会和轮询重复。事件仍按 `om_` 编号入库，用现有游标加 60 秒回看。长连接断开期间的消息由常规轮询补上，网页侧不做补收。
6. **延迟**：现在的延迟主要来自批次静默的 75 秒。要真正变快，接收点名和私聊的路由要同时把 `batchQuietSeconds` 降到 5～10 秒。预计端到端约 10～20 秒，实际以真号验证的测量为准。

不做「网页原生事件」。也就是说，官方接口读不到的会话里的消息，不会由网页侧直接生成事件，因为下游无法用 `om_` 编号读取这类消息，会破坏现有的读取模型。

### 发：`message-hub send`

#### 命令与接口

```
message-hub send --reply-to <om_父消息> [--in-thread] [--mention-bot <ou_编号或机器人名>]... [--mention-user <成员编号>]...
            [--text <正文> | --text-file -] [--transport web] --request-key <调用方唯一键>
message-hub send --chat <oc_编号> [--mention-bot ...] [--mention-user ...] [--text ... | --text-file -] --request-key <...>
message-hub send confirm <发送编号>
message-hub send recall <发送编号>
message-hub sends [--limit N]
message-hub sends show <发送编号>
```

- **在某条消息的话题里回复**：`--reply-to` 填父消息的 `om_` 编号，`--in-thread` 表示回进话题。话题群里的回复必然在话题内：web 传输按协议不带该标记。
- **@ 机器人**：通过 `--mention-bot` 指定。发送前用 `im +chat-members-list --as user` 核对群内机器人名单（普通规则每群缓存 1 小时，指定唯一机器人时实时核对）。允许只有提及、没有文字的消息。正文中的原始 `<at` 标签和全员提及一律拒绝。
- **@ 真人**：用 `--mention-user` 或 MCP 的 `mention_user` 指定群成员。只要提及真人，即使同时提及机器人，也必须逐条由本人确认。闸门实时核对群成员身份，确认时重新核对去向和被提及对象，桌面预览展示正文、姓名和编号。正文里无法分类的 `@` 作为普通文字保留，也需本人确认。只有机器人提及或没有提及的请求，按已批准的白名单规则处理。禁止真人提及的特定规则仍直接拒绝。
- **MCP 工具 `send`**：只有在 bot 可调用模式开启时才出现在工具列表里，参数与 CLI 相同。`confirm` 和 `recall` 不提供 MCP 版本。
- **返回 JSON**：`{send_id, status, transport, chat_id, parent_id, message_id}`。`status` 取值为 `pending_confirm`、`sent`、`failed`、`unknown` 之一。

#### 谁能触发：两种开关

```json
{
  "send": {
    "enabled": false,
    "trigger": "owner",
    "transport": "web",
    "notifyRoute": "default",
    "bots": [{ "bot": "bot:<名称>", "chats": ["oc_..."], "actions": ["reply", "mention-bot"], "perHour": 5 }],
    "limits": { "perMinute": 2, "perHour": 20, "perChatPerHour": 10, "maxChars": 2000 },
    "keepTextDays": 90
  }
}
```

- **只能本人手动触发（`trigger: "owner"`）**：
  1. 任何调用方（包括本人和 bot）执行 `send` 后，只生成一条 `pending_confirm` 记录，并输出预览。
  2. 本人执行 `send confirm`，Windows 用 PowerShell 显示桌面对话框。对话框显示去向、父消息摘要、正文和全部被提及对象，本人点「发送」后才真正发出。
  3. 待确认记录 30 分钟后过期。
  4. 这道确认只能防止误操作和无人值守时发出。调用方和本人是同一个系统用户，所以它不算安全隔离。
- **bot 可调用（`trigger: "bots"`）**：
  - 只有 `bots` 白名单里的 Orca bot 能直接发送。调用方身份用现有订阅功能的 `identify` 判定。
  - 每个 bot 单独限定：能发哪些群、授权动作、每小时条数。
  - 每次直接发送成功后，向本人配置的 `notifyRoute` 推一条 Orca 抄送。直投带去向、摘要和消息编号，Webhook 带编号和计数，由接收方按编号读取摘要。抄送失败单独记入审计。
  - 不在白名单里的 bot，调用结果按「只能本人手动触发」处理，生成待确认记录。
  - 允许按需配置多个 bot，分别设置群与动作的组合。动作包括发新消息、回复和提及机器人，提及机器人需同时获准发新消息或回复。

#### 首批白名单

首批仅授权 Orca bot「运营组组长」在一个指定话题群的已有话题内回复。每次回复只能包含一个 AT 元素，指向该群的指定机器人。符合规则时直接发出，免逐条确认。飞书助理部署时将下列占位符替换为本机实例的真实配置，`notifyRoute` 指向本人的抄送路由。

```json
{
  "send": {
    "enabled": true,
    "trigger": "bots",
    "transport": "web",
    "notifyRoute": "<本人的路由>",
    "bots": [{
      "bot": "bot:运营组组长",
      "chats": ["<指定话题群编号>"],
      "actions": ["reply", "mention-bot"],
      "threadReplyOnly": true,
      "onlyMentionBot": "<指定机器人的开放平台编号>",
      "perHour": 5
    }]
  }
}
```

调用须提供 `--reply-to` 和 `--in-thread`。闸门验证父消息所属群以及已有话题编号，实时核对该群的机器人名单，并以解析出的编号匹配 `onlyMentionBot`。缺少提及、多个提及、其他机器人、附加文字和新话题均拒绝。同一 bot 在同一群的多条规则共同遵守这些限制。

新增 bot、群或动作须由账号本人批准。Message Hub 以本人身份发送时跳过「拉机器人入群」检查。群成员核对用于确认被提及对象的身份。

#### 留痕

状态库新增 `sends` 表，每次发送一行，记录以下字段：

- 发送编号，调用方给的 `request_key`（唯一）。
- 执行者：Orca bot ID，或者本机账号的稳定化名（与 `reconcile` 的做法相同）。
- 触发档位、传输方式。
- 去向：`oc_` 编号、父消息 `om_` 编号、话题编号、是否回进话题。
- 分别记录被提及的机器人和真人。
- 原文和原文的 SHA-256。
- 状态、返回的 `om_` 编号；web 传输另记内部消息 ID 和 `cid`。
- 错误类别，以及创建、确认、发出的时间。

原文默认保留 90 天，到期后只留哈希。`sends` 列表默认不显示正文，`sends show` 才显示。doctor 会报出状态为 `unknown` 的发送条数。

#### 幂等与结果不明

- **同一个 `request_key` 只发一次**：重复调用直接返回第一次的结果。
- **web 传输**：发送前先把 `cid` 写进审计表。如果请求超时或响应无法解析，按 `cid` 在该话题最新的若干 position 里查找。找到就记为 `sent`；找不到就记为 `unknown`，不自动重发，由本人核实后结案。
- web 为本轮唯一传输方式。失败或结果不明时禁止自动切换传输。

### ID 映射（web 传输和会话绑定要用）

- **会话绑定**：执行 `message-hub web bind <oc_编号或群链接>`。
  1. 用 lark-cli 读出群名和最新一条消息的 `message_position`、`create_time`。
  2. 用网页搜索按群名找候选群，拿到内部 ID。
  3. 对每个候选群，按同一个 position 拉一条消息，比对发送时间（精确到毫秒）。
  4. 恰好一个候选群对得上时才写入绑定表。每 24 小时复核一次；复核失败就解除绑定，并在 doctor 里报警。
- **父消息映射**：
  1. 用 lark-cli 读出 `om_` 父消息的会话、position 和发送时间。
  2. 通过绑定表找到内部会话 ID，按 position 拉到网页侧的那条消息。
  3. 时间和发送人类型都对上才使用，任何一项不一致就拒绝发送。
- **机器人 ID**：
  1. 从官方成员列表里拿到机器人的名字。
  2. 在已绑定群最近 200 条网页消息里，找类型为机器人、名字相同的发送人或被 @ 对象。
  3. 找不到时提示本人先让该机器人在群里出现一次。
- **真人 ID**：每条消息均须本人确认。固定协议表中的成员信息缺少开放平台编号，故在官方最近 50 条群消息中查找该成员的发言，与网页最近 200 条消息按群、位置、毫秒时间和发送人类型核对。只接受唯一匹配的内部成员编号，缺少证据、有歧义或身份改变时拒绝发送。
- **回填 `om_` 编号**：发送成功后，复用官方只读 `readContext` 查看话题或群最近 50 条消息。限定同群、同父消息、同话题、本人发送、在本次写入起两分钟内，逐一校验提及编号与正文哈希。匹配结果唯一时写回审计记录。官方索引尚未更新或结果有歧义时保留已发送状态和网页内部编号。
- **待验证的前提**：开放平台的 `message_position` 和网页端的 position 是否同一套编号，目前只是推断，要在真号验证中确认。如果不是，会话绑定和父消息映射都要改为按发送时间加发送人匹配，可靠性会下降。

### 凭据

- **存储内容**：cookie、设备号、CSRF、appKey、网页应用 ID、内部用户 ID、区域、保存时间。这些合成一个 JSON 后整体加密。
- **Windows**：用 DPAPI 的当前用户范围加密。通过 PowerShell 的 `ProtectedData` 完成，明文用 base64 从标准输入传入，不出现在命令行参数和环境变量里。密文保存在数据目录的 `web/session.dpapi`，文件权限继承数据目录。
- **其他平台**：保留凭据读写和删除接口，后续可接入 Mac 钥匙串。当前仅 Windows 启用网页插件。
- **使用方式**：凭据只在使用它的进程内存里解密，不传给子进程。
- **日志**：
  - 插件内部的错误统一包成固定文案的错误类别：auth（登录）、protocol（协议）、network（网络）、rate（限速）、breaker（熔断）。错误里不带响应体、URL 和请求头。
  - 长连接 URL 里含 ticket 和 `access_key`，任何时候都不写日志。
  - 现有的 `appendUnexpectedError` 增加脱敏规则：`session=`、`ticket=`、`access_key=`、`swp_csrf_token`、`passport_web_did`。
  - 测试里给假服务端植入标记凭据，然后检查日志、标准输出和标准错误里都找不到它们。
- **登录与退出**：
  - `message-hub web login` 只能在交互终端由本人执行。它在终端显示二维码，扫码成功并探测通过后才加密保存，输出里只有「已登录」。
  - `message-hub web logout` 删除本地密文，并提示本人去飞书的设备管理里移除这台网页端设备。
  - 登录失效时发 `channel_login_expired` 通知，不自动重新登录。

### 风控

- **默认关闭，共三层**：
  1. 内置插件的 `enabled` 默认是 `false`。
  2. 插件选项里的 `receive` 和 `send` 都是 `false`。
  3. 核心配置里的 `send.enabled` 是 `false`。
- **只读模式**：
  - 网关客户端内置命令白名单。只读命令只有：按 ID 或 position 拉消息、拉会话、按 sid 拉推送包、查联系人或机器人、搜索、换 ticket。
  - 发送和撤回只有在 `send` 开启时，从发送闸门才能调用到。
  - 已读上报、加表情、转发、匿名中转都不实现。
- **限速默认值**：

  | 对象 | 上限 |
  | --- | --- |
  | 网关读请求 | 每分钟 20 次 |
  | 长连接重连 | 退避 10 秒到 30 分钟，每小时最多 6 次 |
  | 发送 | 两次间隔至少 5 秒；每分钟 2 条，每小时 20 条；每群每小时 10 条 |
  | 重复内容 | 10 分钟内对同一父消息发相同内容直接拒绝 |

- **熔断**：遇到以下任一情况，立即停止全部网页流量，把熔断状态和原因写进状态库，发 `channel_degraded` 通知，等本人执行 `message-hub web reset` 才恢复：
  - HTTP 401、403、429。
  - 换不到 ticket。
  - 网关返回的不是 protobuf（例如 HTML 验证页）。
  - 发送返回拒收 ID 2 次。
  - 10 分钟内解码失败 3 次。
  - 服务端主动关闭长连接。
  - 10 分钟内重连失败 3 次。
  - 内部用户 ID 发生变化。

  普通网络错误只做退避重试，不触发熔断。官方轮询不受熔断影响。

### 协议升级失效时的降级与 doctor

- **怎么发现失效**：
  - 上一节的熔断条件。
  - 漏推检测：官方轮询发现了点名，但网页侧在此前 2 分钟内没有对应的唤醒信号，就记一次漏推。一天超过 3 次，doctor 报警告。
- **收的降级**：不需要任何操作，轮询本来就在按原间隔运行。
- **发的降级**：web 传输直接拒绝。恢复后由本人决定是否提交新请求。
- **doctor 新增检查项**：

  | 检查项 | 内容 |
  | --- | --- |
  | `web_plugin` | 是否启用、版本、接口兼容性 |
  | `web_credentials` | 是否存在、是否受 DPAPI 保护、已保存多久 |
  | `web_session` | 只读探测 ticket，插件启用时才执行 |
  | `web_channel` | 连接状态、最近一次推送、熔断状态和原因 |
  | `web_schema` | schema 快照日期，超过 60 天报警告 |
  | `send_policy` | 是否开启、触发档位、白名单数量 |
  | `send_audit` | 状态为 `unknown` 的发送条数 |

## 许可与可参考范围

2026-12-15 仓库所有者决定引入固定版本的生成协议表。来源为 [lark-twin 17762c927597a4108df39f3565c4861a361d4652](https://github.com/deadwood1998/lark-twin/tree/17762c927597a4108df39f3565c4861a361d4652/larkx/protocol/proto)，该提交没有许可证文件。协议表与 LarkAgentX 的 `d288ef4` 版本逐字节一致。

`channels/web/protocol/` 保存去掉样例注释的 `proto.proto` 和附来源头的 `cmd_map.jsonc`。精简版 proto 缺少按位置拉取等请求及 `atUserIdList`，故从同一提交中 `lark_all_pb2.py` 内嵌的 `lark_all.proto` 描述数据选出实际使用的字段和枚举，存入 `schema.jsonc`。运行时只解析本地数据，按完整请求名查表，校验八种允许的请求及对应命令号。

- **可以参考的协议事实**：
  - 接口地址和路径：ticket、网关、长连接、二维码登录、CSRF、用户信息。
  - 请求头和查询参数的名字，`access_key` 的推导公式。
  - Frame 和 Packet 的结构，各命令号。
  - 字段的语义：`rootId`、`parentId`、`isReplyInThread`、`atUserIdList`、图片 key 要同时填 `cryptoToken`、拒收时返回的 ID。
  - 实测得出的行为：拉消息不改已读、加表情会改已读、发送会清掉本人在该会话的未读、转发会去掉 @。

  字段和命令号按固定协议快照核对，实际服务行为待本人在场验证。
- **不能搬的部分**：
  - 对方的全部 Python 源码，包括 `client.py`、`builders.py`、`decoders.py`、`richtext.py`、`auth.py` 和守护进程。
  - 上游生成的 Python 模块和运行逻辑。
  - 抽取脚本本身，以及测试、文档和 skill 的文字。

## 第一个用例：以本人身份在话题群里回复两个话题

需求：另一个 bot 以本人身份，在一个话题群里回复两个已有话题。按父消息的 `message_id` 在话题内回复，正文只 @ 一个机器人，不 @ 人。之所以要这样发，是因为官方机器人已经不在该群。

本人启用 web 插件、发送闸门，绑定群并配置调用方白名单后，bot 可分别提交两次请求。

```text
message-hub send --transport web --reply-to <父消息一> --in-thread --mention-bot <机器人> --request-key <唯一键一>
message-hub send --transport web --reply-to <父消息二> --in-thread --mention-bot <机器人> --request-key <唯一键二>
```

闸门按父消息解析出的群校验权限和成员身份。插件校验绑定、父消息和机器人映射，构造一个 AT 元素并填入提醒列表。在话题群中填入根消息和父消息编号，省略 `isReplyInThread`。发送前持久化 `cid`，成功后回填开放平台编号并抄送本人。

## PR 拆分与测试

测试一律不连真实飞书，具体做法：

- lark-cli 沿用现在的 `invoke` 注入假结果。
- 网关用 127.0.0.1 上的假 HTTP 服务。
- 长连接用测试内的假 WebSocket 服务。
- protobuf 测试数据由我们自己的编码器合成，不使用真号抓包。
- DPAPI 通过注入的执行函数模拟。
- 用标记凭据检查日志脱敏。

| PR | 放哪 | 内容 | 测试 | 估时 |
| --- | --- | --- | --- | --- |
| 插件接口与提前唤醒 | 公开 | `plugins` 配置与加载、`apiVersion` 检查、`hint` 让轮询提前（最小间隔、每小时上限、15 秒补查）、`channel_degraded` 和 `channel_login_expired` 事件、doctor 汇总插件检查项、日志脱敏规则、自检时加载插件 | 用假插件验证：唤醒节流、不兼容版本被跳过、插件抛错不影响轮询、新事件按路由投递、脱敏规则生效 | 1.5 天 |
| 发送闸门与审计 | 公开 | `send`、`send confirm`、`send recall`、`sends` 命令，`sends` 表，两档触发和白名单，限速，@ 校验和正文注入拦截，多 bot 动作授权，幂等键，抄送，MCP 工具按配置显示，doctor 的 `send_policy` 和 `send_audit` | 假 lark-cli：成功、拒绝、超时，重复的 `request_key`，越权的 bot、群和 @，限速边界，确认对话框用注入的函数模拟 | 2 天 |
| 凭据与登录 | 公开 | DPAPI 和预留的钥匙串接口、凭据模型、二维码登录、ticket 探测、CSRF 刷新、`web login`、`web logout`、`web reset` | 注入的系统命令，假账号中心服务（覆盖 0 到 5 各状态），检查标记凭据不出现在任何输出里 | 2.5 天 |
| 协议核心 | 公开 | 固定版本的协议表和命令号表、Frame 和 Packet 编解码、gzip、网关客户端加命令白名单、长连接（握手、心跳、确认、命令号 6、6000、134）、限速、熔断 | 假网关和假长连接：心跳间隔、确认、gzip 帧、坏帧、HTML 响应触发熔断、401 触发熔断、退避重连上限 | 3.5 天 |
| 收：唤醒与会话绑定 | 公开 | 推送分类成唤醒信号、`web bind` 和绑定表、24 小时复核、漏推统计、doctor 的 `web_channel` 和 `web_schema` | 合成推送 → 预期的唤醒信号；绑定时 0 个、1 个、多个候选；复核失败解除绑定；正文不进日志 | 2 天 |
| 发：web 传输 | 公开 | 父消息和机器人 ID 映射、话题群和普通群的回复字段、AT 元素、`cid` 幂等、结果不明时的查找、`om_` 回填、撤回 | 假网关：拒收返回 `-1`、超时后按 `cid` 找到或找不到、映射不一致时拒绝、话题群不带 `isReplyInThread` | 2.5 天 |

真号验证不属于测试，需要本人另行授权，由本人在场执行，约半天。要确认的事项：

- position 编号是否一致。
- 话题群里的回复是否落在正确的话题里。
- 用 AT 元素 @ 机器人能否触发该机器人。
- 唤醒到送达的实际延迟。
- 收消息不会产生已读。

## 附录：协议事实清单

以下列出国内版网页协议的调研记录，随方案保留在公开仓库。

- **账号中心**：`https://accounts.feishu.cn/accounts/qrlogin/init`（请求体里带 `redirect_uri`，响应头带 `x-flow-key`），`/accounts/qrlogin/polling`。请求头示例：`X-App-Id: 1`、`X-Api-Version: 1.0.8`、`X-Device-Info: platform=websdk`、`X-Terminal-Type: 2`。
- **ticket**：`https://login.feishu.cn/suite/passport/frontier_ticket/?local_device_id=<设备号>`，携带 cookie。
- **API 主机**：`https://internal-api-lark-api.feishu.cn`，下面有 `/accounts/web/user`、`/accounts/csrf`、`/im/gateway/`。网关请求头包括 `x-appid`、`x-command`、`x-command-version`、`x-lgw-os-type`、`x-lgw-terminal-type`、`x-source: web`、`x-web-version`、`x-request-id`，内容类型是 `application/x-protobuf`。
- **messenger 页面**：`https://open-dev.feishu.cn/messenger/`，页面里能找到 `appKey` 和 `teaAppId`。
- **长连接**：`wss://msg-frontier.feishu.cn/ws/v2`。查询参数有 `accept_encoding`、`sdk_version`、`version_code`、`type=sdk_main`、`terminal_type=2`、`lark_version`、`aid`、`fpid`、`device_id`、`access_key`、`ticket`、`request_id` 等。
- **Frame 字段**：seqid=1、logid=2、service=3、method=4、headers=5、payloadEncoding=6、payloadType=7、payload=8。
- **Packet 字段**：sid=1、payloadType=2、cmd=3、status=4、payload=5、cid=6。
- **命令号**：1 确认，4 心跳，5 发送消息，6 新消息推送，8 按编号拉消息，9 撤回，43 按位置拉消息，46 按编号拉成员，64 群信息，134 逐条转发推送，6000 只推 sid，11021 综合搜索，12001 按 sid 补拉。
- **会话类型**：1 私聊，2 群，3 旧版话题群；chatMode 为 2 或 3 时是新版话题群。消息的 threadMessageType：1 是话题根消息，2 是话题内回复。
