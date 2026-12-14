# 飞书机器人回调与断线补收

## 卡片交互

`lark-bot` 配置 `cardActions: true` 后，在消息消费者就绪后启动
`event consume card.action.trigger --as bot`，与消息和评论共享长连接。
在开发者后台的回调配置中选择长连接并订阅该回调。每个应用只运行一个卡片消费者。

[lark-cli 1.0.101 的事件定义](https://github.com/larksuite/cli/blob/v1.0.101/events/im/register.go)
要求 `im:message:readonly`。其 [WebSocket 处理器](https://github.com/larksuite/cli/blob/v1.0.101/internal/event/adapter/lark/websocket/feishu.go)
将事件交给本地总线后立即返回，由 [Go SDK 3.7.2](https://github.com/larksuite/oapi-sdk-go/blob/v3.7.2/ws/client.go)
在 3 秒时限内发默认成功应答。CLI 另行解析卡片，
Orca 排队和处理时间不计入应答时间。此版本的 `event list` 只有这一种回调。
`url.preview.get` 需要按链接生成预览，待有预览内容提供方时再考虑由官方 SDK 统一接管长连接，
避免两个独立客户端分流事件。

用事件编号去重，每次点击保留原消息编号、会话、操作者、时间和控件值。
`bot_card_action` 经已有队列和路由投递，交互值作为外部输入只给本机 Orca bot。
过滤延迟更新令牌、整卡内容和原始诊断。点击和评论无法从消息历史还原。

## 消息补收

- 监听 CLI 的 `[source] feishu-websocket` 状态、消费进程退出及丢事件警告。群里安静时保持长连接。
  连续异常 60 秒启动历史轮询，恢复时补读断开窗口，短暂断开也补一次。持久化未完成的窗口，
  翻页或部分会话失败时保留进度。已入队消息继续由 SQLite 按 `message_id` 去重。
- 机器人身份查询失败时沿用同一 profile 的已验证身份，后台重试，连续失败两次也触发轮询。
  首次启动缺少可信身份时记录起点，取得身份后补读。身份冲突仍停止实例。
- 使用 `--as bot` 分页列群（`im:chat:read`），有白名单时直接读取指定群。
  按时间分页读历史（`im:message:readonly`、`im:message.group_msg`、`im:message.p2p_msg:readonly`），
  只接收用户明确点名和私聊。`im:message.group_at_msg:readonly` 可收群点名事件，群历史另需全群消息权限。
  [机器人无法列举私聊](https://github.com/larksuite/cli/blob/v1.0.101/shortcuts/im/im_chat_list.go)，
  从本机队列和已收到的私聊积累会话编号，首次联系恰逢断线时可能漏收。
- `doctor` 和 `status` 报告当前模式、长连接与历史读取最近成功时间、失败状态及独立回调消费者状态。
  Windows 安装时显式设计划任务优先级 5，`doctor` 对其他值告警。

## 静默漏收与本地卡死

定期回查、手动回补和断线补收共用一个串行历史读取器，所有分页共用每 5 秒 5 次的限额。
定期回查单独保存进度。手动请求用 SQLite 事务登记，服务按指定的左闭右开区间执行。
断线时普通回查会让出读取器，恢复后再从已保存的起点继续。重复读取交给现有入队记录去重。

[CLI 状态命令](https://github.com/larksuite/cli/blob/v1.0.101/cmd/event/status.go)
报告本地总线及各消费者的 PID、事件类型和累计收件、丢弃数。`run.js` 启动原生消费者，
探测时用本实例启动的进程和直接子进程匹配总线登记。每分钟独立探测，连续三次异常重拉。
收到数量扣除总线丢弃数后仍有积压，且输出计数持续停滞，才判定消费卡死。
仅通过本实例持有的进程句柄关闭输入并重启，Windows 强制退出只针对启动器及直接消费子进程，
共享总线和同一应用的其他实例可继续工作。

CLI 1.0.101 的本地状态无法证明远端 WebSocket 最近一次心跳成功。保留 CLI 长连接，
若远端静默漏收，靠历史回查补齐仍可读取的群点名和已知私聊。
