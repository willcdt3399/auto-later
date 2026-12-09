/**
 * auto-later —— 额度耗尽后，按预设的每日时间点把「继续」排回原会话。
 *
 * 触发
 *   宿主端的 `session/event` 流：`turn/end` 且 `reason.kind === 'error'`，
 *   且失败码属于额度类。dsh-llm 的规范失败码是 QUOTA / ACCOUNT_QUOTA / RATE_LIMIT
 *   （@deepseek-ai/dsh-llm/src/error.ts）；provider 原始串 `insufficient_quota`
 *   由 dsh-llm 的 isQuotaExceededError 归一为 QUOTA，这里另留原始串匹配兜底，
 *   以防有 provider 不走归一化。
 *
 * 排程
 *   调用官方 `ctx.schedule` 服务的 create()，timing.kind = 'at'，at 用
 *   「本地日历对象」{ date, time, time_zone }，由宿主负责时区换算与持久化。
 *   任务落在 <DSH_HOME>/storages/schedule.json，重启不丢，也能在「自动化任务」页
 *   查看、暂停、删除。
 *
 * 投递
 *   schedule 运行时到点把 prompt 作为 user 角色消息投进目标会话的 inbox，
 *   会话随即起一轮新 turn —— 即「继续」。
 *
 * 本文件是纯宿主插件（没有 client 半边，不会进浏览器打包器），因此可以安全地
 * 静态引用 node 内置模块；同时导出具名与默认两种形态，以兼容 Loader 的不同
 * 加载路径（与 dsh-auto-continue 的做法一致）。
 */
export const name = 'auto-later'

/** 硬依赖官方排程服务：没有它就没有持久化的到点投递。 */
export const inject = ['schedule']

const HTTP_BASE = '/api/auto-later'
const TIME_POINT_PATTERN = /^(\d{1,2}):([0-5]\d)$/
/** 「24:00」表示当日结束，即次日 00:00。 */
const END_OF_DAY_HOUR = 24
/** 本插件在官方任务队列里的标题前缀；跨重载去重靠它识别自己的任务。 */
const TITLE_PREFIX = 'auto-later: '

/** dsh-llm 的规范失败码（@deepseek-ai/dsh-llm/src/error.ts 的 LLM_FAILURE_CODES）。 */
const BUILTIN_QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'])

const DEFAULTS = {
  enabled: true,
  timePoints: ['09:00', '14:00', '20:00'],
  timeZone: 'Asia/Shanghai',
  message: '继续',
  extraTriggerCodes: ['insufficient_quota'],
  minLeadSeconds: 60,
}

// ── 配置归一 ────────────────────────────────────────────────────────────

/**
 * 解析一个时间点。接受 `5:00` 与 `05:00` 两种写法，归一到两位小时。
 * `24:00` 特指「当日结束」，等价于次日 00:00；`24:30` 这类没有对应时刻的写法一律拒绝。
 */
function parseTimePoint(value) {
  const match = TIME_POINT_PATTERN.exec(value)
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > END_OF_DAY_HOUR) return undefined
  if (hour === END_OF_DAY_HOUR && minute !== 0) return undefined
  return { hour, minute, endOfDay: hour === END_OF_DAY_HOUR }
}

function normalizeTimePoints(value) {
  if (!Array.isArray(value)) return [...DEFAULTS.timePoints]
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const parsed = parseTimePoint(item.trim())
    if (parsed === undefined) continue
    const normalized = parsed.endOfDay
      ? '24:00'
      : `${pad2(parsed.hour)}:${pad2(parsed.minute)}`
    if (!out.includes(normalized)) out.push(normalized)
  }
  if (out.length === 0) return [...DEFAULTS.timePoints]
  out.sort()
  return out
}

function normalizeTimeZone(value) {
  if (typeof value !== 'string' || value.trim() === '') return DEFAULTS.timeZone
  const zone = value.trim()
  try {
    // 非法 IANA 名会让构造器抛错；此时退回默认时区而不是让插件挂掉。
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
  } catch {
    return DEFAULTS.timeZone
  }
  return zone
}

function normalizeMessage(value) {
  if (typeof value !== 'string') return DEFAULTS.message
  const trimmed = value.trim()
  return trimmed === '' ? DEFAULTS.message : trimmed
}

function normalizeExtraCodes(value) {
  if (!Array.isArray(value)) return [...DEFAULTS.extraTriggerCodes]
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().toLowerCase()
    if (trimmed === '' || trimmed.length > 100) continue
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function normalizeMinLeadSeconds(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return DEFAULTS.minLeadSeconds
  return Math.floor(n)
}

function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULTS.enabled,
    timePoints: normalizeTimePoints(source.timePoints),
    timeZone: normalizeTimeZone(source.timeZone),
    message: normalizeMessage(source.message),
    extraTriggerCodes: normalizeExtraCodes(source.extraTriggerCodes),
    minLeadSeconds: normalizeMinLeadSeconds(source.minLeadSeconds),
  }
}

// ── 时区与时间点换算 ────────────────────────────────────────────────────

/** 取某一时刻在指定时区的日历字段。hourCycle h23 规避 ICU 把午夜写成 24 的坑。 */
function zonedParts(epochMs, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const parts = {}
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

/** 该时刻在指定时区相对 UTC 的偏移（毫秒）。 */
function zoneOffsetMs(epochMs, timeZone) {
  const p = zonedParts(epochMs, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(epochMs / 1000) * 1000
}

/** 把「某时区的墙上时间」换算成绝对时刻；两次迭代即可收敛（含夏令时偏移）。 */
function instantForLocal(parts, timeZone) {
  const pseudo = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  let epoch = pseudo
  for (let i = 0; i < 3; i++) {
    const next = pseudo - zoneOffsetMs(epoch, timeZone)
    if (next === epoch) break
    epoch = next
  }
  return epoch
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatDate(parts) {
  return `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}`
}

/** 纯日历加天，不受夏令时影响。 */
function addDays(parts, days) {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

/**
 * 当前时间之后、落在配置时间点上的候选时刻，按先后排序。
 * 今天的点已过的会被过滤，剩下的最近一个即是目标；最多覆盖到明天。
 * 「24:00」落在这一天的次日 00:00。
 */
function upcomingOccurrences(nowMs, config) {
  const now = zonedParts(nowMs, config.timeZone)
  const today = { year: now.year, month: now.month, day: now.day }
  const tomorrow = addDays(today, 1)
  const leadMs = config.minLeadSeconds * 1000
  const candidates = []
  for (const point of config.timePoints) {
    const parsed = parseTimePoint(point)
    if (parsed === undefined) continue
    for (const day of [today, tomorrow]) {
      const target = parsed.endOfDay ? addDays(day, 1) : day
      const hour = parsed.endOfDay ? 0 : parsed.hour
      const minute = parsed.endOfDay ? 0 : parsed.minute
      candidates.push({
        date: formatDate(target),
        time: `${pad2(hour)}:${pad2(minute)}:00`,
        point,
        epoch: instantForLocal({ ...target, hour, minute, second: 0 }, config.timeZone),
      })
    }
  }
  // 同一时刻可能由两个写法命中（如同时配了 00:00 与 24:00），只保留一个。
  const unique = new Map()
  for (const candidate of candidates) {
    if (!unique.has(candidate.epoch)) unique.set(candidate.epoch, candidate)
  }
  return [...unique.values()]
    .filter((candidate) => candidate.epoch - nowMs >= leadMs)
    .sort((a, b) => a.epoch - b.epoch)
}

// ── 失败识别 ────────────────────────────────────────────────────────────

function collectErrorStrings(value, out = new Set(), seen = new Set(), depth = 0) {
  if (value === null || value === undefined || depth > 6) return out
  if (typeof value === 'string' || typeof value === 'number') {
    out.add(String(value).toLowerCase())
    return out
  }
  if (typeof value !== 'object' || seen.has(value)) return out
  seen.add(value)
  if (value instanceof Error) {
    if (value.name) out.add(String(value.name).toLowerCase())
    if (value.message) out.add(String(value.message).toLowerCase())
    if (value.cause) collectErrorStrings(value.cause, out, seen, depth + 1)
  }
  for (const key of Object.keys(value)) {
    out.add(key.toLowerCase())
    collectErrorStrings(value[key], out, seen, depth + 1)
  }
  return out
}

function isQuotaFailure(error, extraCodes) {
  if (!error) return false
  const code = typeof error.code === 'string' ? error.code.toUpperCase() : ''
  if (BUILTIN_QUOTA_CODES.has(code)) return true
  if (extraCodes.length === 0) return false
  const haystack = [...collectErrorStrings(error)].join('\n')
  return extraCodes.some((needle) => haystack.includes(needle))
}

// ── 插件主体 ────────────────────────────────────────────────────────────

export async function apply(ctx, config = {}) {
  const effective = normalizeConfig(config)
  /** sessionId -> { id, epoch, date, time }，用于避免重复排程。 */
  const pending = new Map()

  const log = (level, message) => {
    const text = `[auto-later] ${message}`
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') {
        logger[level](text)
        return
      }
    } catch {
      // 落到 console
    }
    if (level === 'warn') console.warn(text)
    else console.info(text)
  }

  log(
    'info',
    `已装载：时间点 ${effective.timePoints.join(', ')}（${effective.timeZone}），`
    + `触发码 ${[...BUILTIN_QUOTA_CODES, ...effective.extraTriggerCodes].join('/')}，`
    + `到点发送「${effective.message}」`,
  )

  /**
   * 查官方任务队列里本插件为该会话排的、尚未投递的任务。
   * 插件重载会清空内存里的 pending 表，靠这一层才能在重载后仍然不重复排程。
   */
  async function findExistingTask(sessionId) {
    const page = await ctx.schedule.list({ active: true, limit: 500 })
    if (!page || !Array.isArray(page.items)) return undefined
    return page.items.find((item) => typeof item.title === 'string'
      && item.title.startsWith(TITLE_PREFIX)
      && item.target
      && item.target.kind === 'session'
      && item.target.sessionId === sessionId)
  }

  /** 列出官方队列里本插件的全部未投递任务，供 HTTP 观察接口展示。 */
  async function listOwnTasks() {
    try {
      const page = await ctx.schedule.list({ active: true, limit: 500 })
      if (!page || !Array.isArray(page.items)) return []
      return page.items
        .filter((item) => typeof item.title === 'string' && item.title.startsWith(TITLE_PREFIX))
        .map((item) => ({
          id: item.id,
          title: item.title,
          scheduledAt: item.scheduledAt,
          sessionId: item.target ? item.target.sessionId : undefined,
        }))
    } catch (error) {
      log('warn', `查询官方任务队列失败：${String(error)}`)
      return []
    }
  }

  /**
   * 依次尝试候选时刻；某个本地时刻不存在（夏令时跳变）时宿主会拒绝，
   * 此时顺延到下一个候选。
   */
  async function scheduleFirst(session, candidates, reservation) {
    // 先问官方队列：即便插件刚重载、内存记录已空，也不重复排程。
    try {
      const existing = await findExistingTask(session.id)
      if (existing !== undefined) {
        const epoch = Date.parse(existing.scheduledAt)
        const local = Number.isFinite(epoch) ? zonedParts(epoch, effective.timeZone) : undefined
        reservation.id = existing.id
        reservation.epoch = Number.isFinite(epoch) ? epoch : reservation.epoch
        if (local !== undefined) {
          reservation.date = formatDate(local)
          reservation.time = `${pad2(local.hour)}:${pad2(local.minute)}:00`
          reservation.point = `${pad2(local.hour)}:${pad2(local.minute)}`
        }
        log('info', `会话 ${session.id} 已有官方排程任务 ${existing.id}（${existing.title}），不再重复排程`)
        return
      }
    } catch (error) {
      log('warn', `查询既有排程失败：${String(error)}`)
    }
    for (const candidate of candidates) {
      try {
        const task = await ctx.schedule.create(
          {
            title: `${TITLE_PREFIX}额度恢复后继续（${candidate.date} ${candidate.time.slice(0, 5)}）`,
            prompt: effective.message,
            timing: {
              kind: 'at',
              at: { date: candidate.date, time: candidate.time, time_zone: effective.timeZone },
            },
            target: { kind: 'session', sessionId: session.id },
          },
          // 把本会话登记为 acting session，宿主便不会往它注入变更通知。
          session.id,
        )
        reservation.id = task.id
        reservation.epoch = candidate.epoch
        reservation.date = candidate.date
        reservation.time = candidate.time
        reservation.point = candidate.point
        log(
          'info',
          `会话 ${session.id} 已排程：${candidate.date} ${candidate.time.slice(0, 5)}`
          + `（${effective.timeZone}）投递「${effective.message}」，任务 ${task.id}`,
        )
        return
      } catch (error) {
        log('warn', `排程 ${candidate.date} ${candidate.time} 失败：${String(error)}`)
      }
    }
    // 全部候选都失败：释放占位，下一次触发还能重来。
    pending.delete(session.id)
    log('warn', `会话 ${session.id} 的所有候选时间点都排程失败`)
  }

  // ── 触发源：会话因额度耗尽而中断 ────────────────────────────────────
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const reason = event.data ? event.data.reason : undefined
    if (!reason || reason.kind !== 'error') return
    if (!effective.enabled) return
    if (!isQuotaFailure(reason.error, effective.extraTriggerCodes)) return

    const now = Date.now()
    const scheduled = pending.get(session.id)
    if (scheduled && scheduled.epoch > now) {
      log(
        'info',
        `会话 ${session.id} 已有待发排程（${scheduled.date} ${scheduled.time.slice(0, 5)}），不再重复排程`,
      )
      return
    }
    const candidates = upcomingOccurrences(now, effective)
    if (candidates.length === 0) {
      log('warn', `没有满足最小提前量的时间点，无法为会话 ${session.id} 排程`)
      return
    }
    // 同步占位。create() 是异步的，若等它返回后才记账，连着两次额度失败
    // 就会排出两个重复任务。
    const reservation = {
      id: null,
      epoch: candidates[0].epoch,
      date: candidates[0].date,
      time: candidates[0].time,
      point: candidates[0].point,
    }
    pending.set(session.id, reservation)
    void scheduleFirst(session, candidates, reservation)
  })

  // ── 会话销毁：清掉待发记录 ──────────────────────────────────────────
  ctx.on('session/disposed', (session) => {
    pending.delete(session.id)
  })

  // ── HTTP 观察与配置入口 ─────────────────────────────────────────────
  ctx.inject(['webServer'], (wctx) => {
    wctx.effect(() => {
      const sendJson = (res, status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }

      const describe = () => {
        const now = Date.now()
        const next = upcomingOccurrences(now, effective)[0]
        return {
          config: effective,
          nextOccurrence: next === undefined
            ? null
            : {
              date: next.date,
              time: next.time.slice(0, 5),
              point: next.point,
              timeZone: effective.timeZone,
              at: new Date(next.epoch).toISOString(),
            },
          pending: [...pending.entries()].map(([sessionId, item]) => ({
            sessionId,
            taskId: item.id,
            date: item.date,
            time: item.time.slice(0, 5),
            point: item.point,
            at: new Date(item.epoch).toISOString(),
          })),
        }
      }

      const routes = [
        {
          kind: 'exact',
          path: `${HTTP_BASE}/config`,
          handler: async (req, res) => {
            if (req.method === 'GET' || req.method === 'HEAD') {
              // 官方队列里本插件尚未投递的任务：跨重载去重的事实依据。
              const scheduledTasks = await listOwnTasks()
              sendJson(res, 200, { ok: true, ...describe(), scheduledTasks })
              return
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method not allowed' })
              return
            }
            let body = ''
            try {
              req.setEncoding('utf8')
              for await (const chunk of req) body += chunk
            } catch {
              sendJson(res, 400, { ok: false, error: 'could not read request body' })
              return
            }
            let updates
            try {
              updates = JSON.parse(body === '' ? '{}' : body)
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid json' })
              return
            }
            if (updates === null || typeof updates !== 'object' || Array.isArray(updates)) {
              sendJson(res, 400, { ok: false, error: 'body must be a json object' })
              return
            }

            const editor = ctx.get('configEditor')
            const entry = ctx.fiber ? ctx.fiber.entry : undefined
            if (!editor || !entry) {
              sendJson(res, 503, {
                ok: false,
                error: 'Configuration cannot be saved in this profile; edit the auto-later row in the profile patch instead.',
              })
              return
            }
            try {
              await editor.edit(entry, (raw) => ({ ...raw, ...updates }))
              sendJson(res, 200, {
                ok: true,
                note: 'Saved. The plugin reloads with the new configuration.',
                ...describe(),
              })
            } catch (error) {
              sendJson(res, 400, { ok: false, error: String(error) })
            }
          },
        },
      ]

      const disposers = routes.map((route) => wctx.webServer.register(route))
      return () => disposers.forEach((dispose) => dispose())
    })
  })

  // ── 卸载清理 ────────────────────────────────────────────────────────
  ctx.effect(() => () => {
    pending.clear()
  })
}

// 具名与默认双导出：Loader 的不同加载路径对两种形式的接受度不同。
export default { apply, inject, name }
