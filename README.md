# auto-later

> 沙漏走到下一个时间点，把「继续」投回那个额度耗尽的会话。

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的宿主插件。会话因**额度耗尽**而中断时，它取出当前时间之后最近的一个每日时间点，借 DSH **官方的自动化任务（`schedule`）**在那一刻把一条「继续」投回原会话。

典型场景：Coding Plan 的五小时额度用尽，会话停在半路。你不想守着刷新，于是让它自己在 `09:00 / 14:00 / 20:00` 这些点各试一次——额度回来了就续跑，没回来就等下一个点。

## 它解决什么问题

| 痛点 | 做法 |
|---|---|
| 额度一耗尽，人就得守着会话干等 | 触发后自动排程到下一个时间点，到点自动发「继续」 |
| 手写定时器在 DSH 重启后就没了 | 用 DSH 官方任务队列，任务持久化、重启不丢、停机期间错过的按官方规则补投 |
| 任务看不见、管不了 | 直接落在官方「自动化任务」页，可查看、暂停、删除、手动立即执行 |
| 消息进会话时太吵 | 投递走官方提醒框式文案，不额外插变更通知 |

## 安装

需要 DSH ≥ 0.2.2-rc.1。

### 方式一 · DSH 插件页

打开侧栏 **Plugins** 页 → **添加插件** → 填入仓库地址或包名 → 选择可用安装源 → **安装**。

```
github:willcdt3399/auto-later
```

### 方式二 · 命令行

```bash
dsh plugin --profile <你的 profile> add github:willcdt3399/auto-later
```

`profile` 用 `desktop`（桌面版）或 `web`。安装后立刻生效，无需重启。

### 方式三 · 从 npm 装

```bash
dsh plugin --profile <你的 profile> add auto-later
```

npm 版的好处是插件页能直接查版本并**一键更新**。首次发布后即可用。

## 配置

配置写在插件行的 `config` 里（安装后落在 profile 的 patch 层，改完重载插件即生效）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关，关掉后不再排程 |
| `timePoints` | `["09:00","14:00","20:00"]` | 每日时间点，24 小时制 `HH:mm`；触发后取当前时间之后最近的一个。接受 `5:00` 这类单数字小时（归一为 `05:00`），也接受 `24:00`（= 次日 00:00；`24:30` 这类无对应时刻的写法会被拒绝） |
| `timeZone` | `"Asia/Shanghai"` | 时间点所属的 IANA 时区 |
| `message` | `"继续"` | 到点投回会话的正文 |
| `extraTriggerCodes` | `["insufficient_quota"]` | 额外按原始错误串匹配的关键词（大小写不敏感） |
| `minLeadSeconds` | `60` | 排出的时刻至少要比「现在」晚多少秒 |

也可以在运行时改，走 DSH 官方配置编辑器（改完插件自动重载）：

```bash
curl -X POST http://127.0.0.1:4208/api/auto-later/config \
  -H 'content-type: application/json' \
  -d '{"timePoints":["10:00","16:00","22:00"]}'
```

查看当前生效配置、下一个时间点、待发排程与官方队列里本插件的任务：

```bash
curl http://127.0.0.1:4208/api/auto-later/config
```

> `POST` 需要该 profile 挂载了 `configEditor`；没有时接口会明确返回 503 并提示改 profile patch，不会假装保存成功。

## 工作原理

| 环节 | 做法 | 依据 |
|---|---|---|
| 识别中断 | 监听 `session/event` 的 `turn/end`，认 `reason.kind === 'error'` 且失败码属额度类 | DSH 的会话事件流 |
| 额度码 | `QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT`；provider 原始串 `insufficient_quota` 由 DSH 的 LLM 层归一为 `QUOTA`，插件另留原始串匹配兜底 | `@deepseek-ai/dsh-llm` 的规范失败码 |
| 取时间点 | 用 `Intl` 取指定时区的墙上时间，算出「现在之后最近的一个」 | 纯本地换算，含跨月/跨年边界 |
| 排程 | `ctx.schedule.create()`，`timing.kind = 'at'`，`at` 传「本地日历对象」`{ date, time, time_zone }` | 宿主负责时区换算与持久化 |
| 重启不丢 | 任务落在 `<DSH_HOME>/storages/schedule.json`，走官方任务队列 | 与 `dsh-send-later` 相同的投递通道 |
| 到点发送 | 宿主把 prompt 作为 user 角色消息投进目标会话 inbox，会话随即起新 turn | `@deepseek-ai/dsh-schedule` 的投递契约 |

**没有自己造定时器。** 插件内 `setTimeout` 会在 DSH 重启后蒸发，而官方任务队列会保留任务并在宿主恢复后补投最近错过的一次。

## 行为细则

- **一次会话只排一个。** 已有待发排程时不再重复排；排程时刻过去后重新触发会排新的。去重有两层：内存表拦同进程内的重复触发；跨重载（改配置、换包）由官方任务队列兜底——排程前先查队列里是否已有本插件为该会话排的未投递任务，有则不新建、只认领。
- **候选顺延。** 若某个本地时刻在宿主侧不存在（例如夏令时跳变），宿主会拒绝该时刻，插件顺延到下一个候选。
- **不留变更通知。** 排程时把本会话登记为 acting session，宿主因此不会往它注入「任务变更」通知。
- **投递文案。** 宿主不会把 `message` 原文裸投：前面会加官方提醒抬头（一次性 `at` 任务是 `[SCHEDULE REMINDER]`，周期任务是 `[SCHEDULE REMINDER BATCH]`），正文以 JSON 字段承载（`reminder_prompt_json` / `reminders_json`）。模型读到的是抬头加这段 JSON，文字内容仍是 `message` 本身。

## 已知边界

- **宿主必须在线。** DSH 停机期间错过的时刻，按 DSH 官方规则在宿主恢复后补投最近错过的一次。
- **目标会话不能被归档。** 归档或已停止的会话会被宿主拒绝投递。
- **时区按墙上时间比较。** 候选时刻的先后用本地墙上时间判断；带夏令时的时区在切换当天的那个小时可能有一小时偏差。
- **不做退避重试。** 额度若在时间点仍未恢复，那一次投递不会推动会话；需要更密的排程请缩短 `timePoints` 间隔。
- **只管本会话。** 插件只给**触发失败的那个会话**排程，不会替你给别的会话补发。

## 开发

```bash
npm test          # 22 项自测：时区换算、时间点选取、额度码识别、排程入参、HTTP 接口
npm run check     # 语法检查
```

自测不依赖 DSH 运行时，用桩 `ctx` 驱动插件。

## 许可

MIT © [willcdt3399](https://github.com/willcdt3399)
