/**
 * auto-later 的自测：不依赖 DSH 运行时，用桩 ctx 驱动插件，断言它排出来的任务是对的。
 *
 * 运行：node test/run.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// ── 把插件源码复制成一份可测模块：剥掉插件导出，额外暴露内部纯函数 ──────────
const here = new URL('.', import.meta.url)
const source = readFileSync(new URL('../index.js', here), 'utf8')
const testable = source
  .replace('export async function apply', 'async function apply')
  .replace('export const name =', 'const name =')
  .replace('export const inject =', 'const inject =')
  .replace(
    'export default { apply, inject, name }',
    'export default { apply, inject, name, upcomingOccurrences, isQuotaFailure, normalizeConfig }',
  )
if (testable.includes('export default { apply, inject, name }')) {
  throw new Error('源码形态与测试假设不符：默认导出语句没匹配上')
}
const dir = mkdtempSync(join(tmpdir(), 'auto-later-test-'))
const file = join(dir, 'plugin.mjs')
writeFileSync(file, testable, 'utf8')
const plugin = await import(pathToFileURL(file).href)
const { apply, upcomingOccurrences, isQuotaFailure, normalizeConfig } = plugin.default

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
    console.info(`  ok  ${name}`)
  } catch (error) {
    console.error(`  FAIL ${name}`)
    console.error(String(error && error.stack ? error.stack : error))
    process.exitCode = 1
  }
}

const SHANGHAI = 'Asia/Shanghai'
const timePoints = ['09:00', '14:00', '20:00']

function config(overrides = {}) {
  return normalizeConfig({ timePoints, timeZone: SHANGHAI, ...overrides })
}

function atLocal(iso) {
  return Date.parse(iso)
}

console.info('auto-later 自测')

// ── 下一个时间点的选取 ────────────────────────────────────────────────────
test('早上 8 点 → 今天 09:00', () => {
  const next = upcomingOccurrences(atLocal('2026-12-09T08:00:00+08:00'), config())[0]
  assert.equal(next.date, '2026-12-09')
  assert.equal(next.time, '09:00:00')
})

test('下午 13:30 → 今天 14:00', () => {
  const next = upcomingOccurrences(atLocal('2026-12-09T13:30:00+08:00'), config())[0]
  assert.equal(next.date, '2026-12-09')
  assert.equal(next.time, '14:00:00')
})

test('晚上 21:00 → 明天 09:00', () => {
  const next = upcomingOccurrences(atLocal('2026-12-09T21:00:00+08:00'), config())[0]
  assert.equal(next.date, '2026-12-10')
  assert.equal(next.time, '09:00:00')
})

test('正好 20:00:00 → 顺延到明天 09:00（minLead 60 秒）', () => {
  const next = upcomingOccurrences(atLocal('2026-12-09T20:00:00+08:00'), config())[0]
  assert.equal(next.date, '2026-12-10')
  assert.equal(next.time, '09:00:00')
})

test('跨月边界：12-31 23:00 → 明年 01-01', () => {
  const next = upcomingOccurrences(atLocal('2026-12-31T23:00:00+08:00'), config())[0]
  assert.equal(next.date, '2027-01-01')
  assert.equal(next.time, '09:00:00')
})

test('UTC 偏移正确：09:00 Asia/Shanghai = 01:00 UTC', () => {
  const next = upcomingOccurrences(atLocal('2026-12-09T08:00:00+08:00'), config())[0]
  assert.equal(new Date(next.epoch).toISOString(), '2026-12-09T01:00:00.000Z')
})

// ── 额度码识别 ────────────────────────────────────────────────────────────
test('QUOTA / RATE_LIMIT / ACCOUNT_QUOTA 算额度耗尽', () => {
  const cfg = config()
  assert.equal(isQuotaFailure({ code: 'QUOTA' }, cfg.extraTriggerCodes), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT' }, cfg.extraTriggerCodes), true)
  assert.equal(isQuotaFailure({ code: 'ACCOUNT_QUOTA' }, cfg.extraTriggerCodes), true)
})

test('其它失败码不算额度耗尽', () => {
  const cfg = config()
  assert.equal(isQuotaFailure({ code: 'SERVER' }, cfg.extraTriggerCodes), false)
  assert.equal(isQuotaFailure({ code: 'INVALID_CREDENTIAL' }, cfg.extraTriggerCodes), false)
  assert.equal(isQuotaFailure(undefined, cfg.extraTriggerCodes), false)
})

test('provider 原始串 insufficient_quota 能命中', () => {
  const cfg = config()
  assert.equal(isQuotaFailure({ code: 'X', message: 'insufficient_quota' }, cfg.extraTriggerCodes), true)
})

// ── 配置归一 ──────────────────────────────────────────────────────────────
test('单数字小时归一，非法时间点被丢弃，全非法时回退默认', () => {
  assert.deepEqual(normalizeConfig({ timePoints: ['9:00', '25:00', '09:30'] }).timePoints, ['09:00', '09:30'])
  assert.deepEqual(normalizeConfig({ timePoints: ['bogus'] }).timePoints, ['09:00', '14:00', '20:00'])
})

test('24:00 被接受为「当日结束」，24:30 / 25:00 被拒绝', () => {
  assert.deepEqual(
    normalizeConfig({ timePoints: ['5:00', '10:00', '15:00', '20:00', '24:00'] }).timePoints,
    ['05:00', '10:00', '15:00', '20:00', '24:00'],
  )
  assert.deepEqual(normalizeConfig({ timePoints: ['24:30'] }).timePoints, ['09:00', '14:00', '20:00'])
})

test('24:00 落在次日 00:00', () => {
  const cfg = config({ timePoints: ['05:00', '10:00', '15:00', '20:00', '24:00'] })
  const evening = upcomingOccurrences(atLocal('2026-12-09T21:00:00+08:00'), cfg)[0]
  assert.equal(evening.date, '2026-12-10')
  assert.equal(evening.time, '00:00:00')
  assert.equal(evening.point, '24:00')
  const late = upcomingOccurrences(atLocal('2026-12-09T23:30:00+08:00'), cfg)[0]
  assert.equal(late.date, '2026-12-10')
  assert.equal(late.time, '00:00:00')
  const afternoon = upcomingOccurrences(atLocal('2026-12-09T14:20:00+08:00'), cfg)[0]
  assert.equal(afternoon.date, '2026-12-09')
  assert.equal(afternoon.time, '15:00:00')
  assert.equal(afternoon.point, '15:00')
})

test('非法时区回退默认', () => {
  assert.equal(normalizeConfig({ timeZone: 'Mars/Olympus' }).timeZone, 'Asia/Shanghai')
})

// ── 端到端：桩 ctx 驱动插件 ────────────────────────────────────────────────
function makeCtx({ editor, existingTasks = [] } = {}) {
  const handlers = new Map()
  const routes = []
  const created = []
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    inject(deps, callback) {
      if (deps.includes('webServer')) {
        callback({
          effect(fn) {
            const dispose = fn()
            disposers.push(dispose)
          },
          webServer: {
            register(route) {
              routes.push(route)
              return () => {}
            },
          },
        })
      }
    },
    effect(fn) {
      disposers.push(fn())
    },
    get(name) {
      if (name === 'configEditor') return editor
      return undefined
    },
    fiber: { entry: { id: 'auto-later' } },
    schedule: {
      async create(request, actorSessionId) {
        created.push({ request, actorSessionId })
        return { id: `schedule-test-${created.length}` }
      },
      async list() {
        return { items: existingTasks, shown: existingTasks.length, total: existingTasks.length, limit: 500, offset: 0 }
      },
    },
  }
  return { ctx, handlers, routes, created, disposers }
}

function fire(handlers, event, session, payload) {
  for (const handler of handlers.get('session/event') ?? []) handler(session, payload)
}

async function testApply() {
  const { ctx, handlers, routes, created } = makeCtx()
  await apply(ctx, { timePoints, timeZone: SHANGHAI })

  fire(handlers, 'session/event', { id: 'sess-1' }, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'QUOTA', message: 'quota exceeded' } } },
  })
  // 排程前要先 await 官方队列查询，让异步流程走完。
  await new Promise((resolve) => setTimeout(resolve, 20))

  test('turn/end + 额度错误 → 排出一个 at 任务', () => {
    assert.equal(created.length, 1)
    const { request, actorSessionId } = created[0]
    assert.equal(request.timing.kind, 'at')
    assert.equal(request.target.kind, 'session')
    assert.equal(request.target.sessionId, 'sess-1')
    assert.equal(request.prompt, '继续')
    assert.equal(actorSessionId, 'sess-1', 'acting session 应为会话本身，宿主才不会注入变更通知')
    assert.match(request.title, /^auto-later: /)
    assert.ok(request.title.length <= 120, 'title 不得超过 120 字符')
    assert.ok(request.timing.at.date.length === 10)
    assert.match(request.timing.at.time, /^\d{2}:\d{2}:\d{2}$/)
    assert.equal(request.timing.at.time_zone, SHANGHAI)
  })

  test('同一会话重复触发不会重复排程', () => {
    fire(handlers, 'session/event', { id: 'sess-1' }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } },
    })
    assert.equal(created.length, 1)
  })

  test('非额度错误不排程', () => {
    fire(handlers, 'session/event', { id: 'sess-2' }, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'SERVER' } } },
    })
    assert.equal(created.length, 1)
  })

  test('非 turn/end 事件不排程', () => {
    fire(handlers, 'session/event', { id: 'sess-2' }, { type: 'user/message', data: {} })
    fire(handlers, 'session/event', { id: 'sess-2' }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    assert.equal(created.length, 1)
  })

  test('HTTP GET 返回生效配置与下一个时间点', async () => {
    const route = routes.find((item) => item.path === '/api/auto-later/config')
    assert.ok(route, '应注册 /api/auto-later/config')
    let status = 0
    let payload = ''
    await route.handler(
      { method: 'GET' },
      { writeHead(code) { status = code }, end(body) { payload = body } },
    )
    assert.equal(status, 200)
    const parsed = JSON.parse(payload)
    assert.equal(parsed.ok, true)
    assert.deepEqual(parsed.config.timePoints, timePoints)
    assert.equal(parsed.config.timeZone, SHANGHAI)
    assert.ok(parsed.nextOccurrence, '应给出下一个时间点')
    assert.equal(parsed.pending.length, 1)
    assert.equal(parsed.pending[0].sessionId, 'sess-1')
    assert.ok(Array.isArray(parsed.scheduledTasks), '应给出官方队列里的本插件任务')
  })
}

async function testDurableDedupe() {
  // 模拟插件重载后内存记录已空、但官方队列里还留着本插件的任务。
  const existing = {
    id: 'schedule-existing-1',
    title: 'auto-later: 额度恢复后继续（2026-12-09 15:00）',
    scheduledAt: '2026-12-09T07:00:00.000Z',
    target: { kind: 'session', sessionId: 'sess-9' },
  }
  const { ctx, handlers, routes, created } = makeCtx({ existingTasks: [existing] })
  await apply(ctx, { timePoints, timeZone: SHANGHAI })

  fire(handlers, 'session/event', { id: 'sess-9' }, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'QUOTA' } } },
  })
  // 跨重载去重要先 await 官方队列查询，让异步流程走完。
  await new Promise((resolve) => setTimeout(resolve, 20))

  test('官方队列已有本插件任务时，内存记录为空也不重复排程', () => {
    assert.equal(created.length, 0, '不应新建任务')
  })

  test('既有任务被认领，出现在 pending 与 scheduledTasks 里', async () => {
    const route = routes.find((item) => item.path === '/api/auto-later/config')
    let payload = ''
    await route.handler(
      { method: 'GET' },
      { writeHead() {}, end(body) { payload = body } },
    )
    const parsed = JSON.parse(payload)
    assert.equal(parsed.scheduledTasks.length, 1)
    assert.equal(parsed.scheduledTasks[0].id, 'schedule-existing-1')
    assert.equal(parsed.pending.length, 1)
    assert.equal(parsed.pending[0].taskId, 'schedule-existing-1')
    assert.equal(parsed.pending[0].sessionId, 'sess-9')
  })
}

async function testApplyConfigSave() {
  const edits = []
  const editor = {
    async edit(entry, change) {
      edits.push(change({ timePoints }, {}))
    },
  }
  const { ctx, routes } = makeCtx({ editor })
  await apply(ctx, { timePoints, timeZone: SHANGHAI })
  const route = routes.find((item) => item.path === '/api/auto-later/config')
  let status = 0
  let payload = ''
  await route.handler(
    {
      method: 'POST',
      setEncoding() {},
      [Symbol.asyncIterator]: async function* () { yield JSON.stringify({ timePoints: ['10:00'] }) },
    },
    { writeHead(code) { status = code }, end(body) { payload = body } },
  )
  test('POST 通过 configEditor 写入新时间点', () => {
    assert.equal(status, 200)
    assert.equal(edits.length, 1)
    assert.deepEqual(edits[0].timePoints, ['10:00'])
    assert.equal(JSON.parse(payload).ok, true)
  })
}

async function testApplyWithoutEditor() {
  const { ctx, routes } = makeCtx()
  await apply(ctx, { timePoints, timeZone: SHANGHAI })
  const route = routes.find((item) => item.path === '/api/auto-later/config')
  let status = 0
  let payload = ''
  await route.handler(
    {
      method: 'POST',
      setEncoding() {},
      [Symbol.asyncIterator]: async function* () { yield '{}' },
    },
    { writeHead(code) { status = code }, end(body) { payload = body } },
  )
  test('没有 configEditor 时 POST 明确报 503，不假装保存', () => {
    assert.equal(status, 503)
    assert.equal(JSON.parse(payload).ok, false)
  })
}

await testApply()
await testDurableDedupe()
await testApplyConfigSave()
await testApplyWithoutEditor()

console.info(`\n${passed} 项通过`)
if (process.exitCode) console.error('存在失败用例')
