import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, unlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULTS,
  NARRATION_TEXT,
  nudgeText,
  apply,
  applyTurn,
  counterOf,
  getConfig,
  handleSessionEvent,
  inspectCounter,
  isCompactionSignal,
  isSilentStep,
  isWorkspaceEnabled,
  workspacePathOf,
  resetClock,
  resetConfigCache,
  resetReminderCooldown,
  setClock,
  takeReminder,
} from '../index.js'

const ORIGINAL_ENV = {
  DSH_NARRATION_CONFIG: process.env.DSH_NARRATION_CONFIG,
  DSH_HOME: process.env.DSH_HOME,
  DSH_NARRATION_REASONING_STEPS: process.env.DSH_NARRATION_REASONING_STEPS,
  DSH_NARRATION_REMINDER: process.env.DSH_NARRATION_REMINDER,
}

let tempDir
let now = 1_700_000_000_000

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function writeConfig(value) {
  const path = join(tempDir, 'narration-policy.json')
  writeFileSync(path, JSON.stringify(value))
  process.env.DSH_NARRATION_CONFIG = path
  resetConfigCache()
  return path
}

function writeRawConfig(path, text, mtimeMs) {
  writeFileSync(path, text)
  if (mtimeMs !== undefined) {
    const stamp = new Date(mtimeMs)
    utimesSync(path, stamp, stamp)
  }
}

function assistantEvent(turn, blocks, id) {
  const message = { content: blocks }
  if (id !== undefined) message.id = id
  return {
    type: 'assistant/message',
    data: {
      turn,
      message,
    },
  }
}

function reasoningOnly() {
  return [{ type: 'reasoning', text: '先查一下目录' }]
}

function toolCallOnly() {
  return [{ type: 'tool-call', name: 'read', arguments: '{}' }]
}

function textBearing() {
  return [
    { type: 'reasoning', text: '准备改文件' },
    { type: 'text', text: '接下来改配置。' },
    { type: 'tool-call', name: 'edit', arguments: '{}' },
  ]
}

function createSession(extra = {}) {
  return { ...extra }
}

function createCtx() {
  const hooks = Object.create(null)
  const sections = []
  return {
    hooks,
    sections,
    effect(fn) {
      return fn()
    },
    systemPrompt: {
      section(spec) {
        sections.push(spec)
        return () => {}
      },
    },
    on(name, handler) {
      hooks[name] = handler
    },
  }
}

async function fireSilentSteps(session, count, startTurn = 1, idPrefix) {
  for (let i = 0; i < count; i += 1) {
    const id = idPrefix === undefined ? undefined : `${idPrefix}-${startTurn}-${i}`
    handleSessionEvent(session, assistantEvent(startTurn, toolCallOnly(), id))
  }
}

function collectReminders(session, config, steps, turn = 1) {
  const hits = []
  for (let i = 0; i < steps; i += 1) {
    handleSessionEvent(session, assistantEvent(turn, toolCallOnly(), `long-${turn}-${i}`))
    const taken = takeReminder(counterOf(session), config)
    if (taken !== null) hits.push({ step: i + 1, silentSteps: taken })
  }
  return hits
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-narration-'))
  delete process.env.DSH_NARRATION_REASONING_STEPS
  delete process.env.DSH_NARRATION_REMINDER
  now = 1_700_000_000_000
  setClock(() => now)
  writeConfig({})
})

afterEach(() => {
  restoreEnv()
  resetConfigCache()
  resetClock()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

describe('silent step counting', () => {
  it('counts reasoning-only messages as silent', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, reasoningOnly()))
    assert.equal(inspectCounter(session).silentSteps, 1)
    assert.equal(isSilentStep(reasoningOnly()), true)
  })

  it('counts tool-call-only messages as silent', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    assert.equal(inspectCounter(session).silentSteps, 2)
    assert.equal(isSilentStep(toolCallOnly()), true)
  })

  it('resets the counter when a message has non-empty text', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, reasoningOnly()))
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    handleSessionEvent(session, assistantEvent(1, textBearing()))
    assert.equal(inspectCounter(session).silentSteps, 0)
    assert.equal(isSilentStep(textBearing()), false)
  })

  it('does not count empty or whitespace-only text as speech', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, [
      { type: 'text', text: '   ' },
      { type: 'tool-call', name: 'grep', arguments: '{}' },
    ]))
    assert.equal(inspectCounter(session).silentSteps, 1)
  })

  it('counts a redelivered assistant message ID only once', () => {
    const session = createSession()
    const event = assistantEvent(1, toolCallOnly(), 'msg-replay-1')
    handleSessionEvent(session, event)
    handleSessionEvent(session, event)
    handleSessionEvent(session, { ...event, data: { ...event.data, message: { ...event.data.message } } })
    assert.equal(inspectCounter(session).silentSteps, 1)
  })
})

describe('turn change and undefined-turn guard', () => {
  it('resets silent steps and reminders when the turn changes', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    const counter = counterOf(session)
    counter.reminders = 1
    handleSessionEvent(session, assistantEvent(2, toolCallOnly()))
    const snapshot = inspectCounter(session)
    assert.equal(snapshot.turn, 2)
    assert.equal(snapshot.turnIndex, 2)
    assert.equal(snapshot.silentSteps, 1)
    assert.equal(snapshot.reminders, 0)
  })

  it('does not corrupt turnIndex or reset silentSteps when turn is missing', () => {
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    const before = inspectCounter(session)
    handleSessionEvent(session, {
      type: 'assistant/message',
      data: { message: { content: toolCallOnly() } },
    })
    const after = inspectCounter(session)
    assert.equal(after.turn, 1)
    assert.equal(after.turnIndex, before.turnIndex)
    assert.equal(after.silentSteps, before.silentSteps + 1)
  })

  it('applyTurn ignores undefined turns', () => {
    const counter = {
      silentSteps: 3,
      turn: 4,
      reminders: 1,
      turnIndex: 2,
      lastReminderTurnIndex: 2,
      awaitingFollowUp: true,
      silentStepsAtLastReminder: 3,
      lastAssistantMessageId: 'keep',
      denyBatchKey: 'batch',
      denyBatchSteps: 3,
    }
    assert.equal(applyTurn(counter, undefined), false)
    assert.deepEqual(counter, {
      silentSteps: 3,
      turn: 4,
      reminders: 1,
      turnIndex: 2,
      lastReminderTurnIndex: 2,
      awaitingFollowUp: true,
      silentStepsAtLastReminder: 3,
      lastAssistantMessageId: 'keep',
      denyBatchKey: 'batch',
      denyBatchSteps: 3,
    })
  })
})

describe('cooldown and compaction reset', () => {
  it('honors minTurnsBetweenReminders until compaction clears the cooldown', () => {
    writeConfig({ reasoningSteps: 2, minTurnsBetweenReminders: 3, maxPerTurn: 1, repeatAfterSteps: 4 })
    const session = createSession()
    const config = getConfig()

    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    assert.equal(inspectCounter(session).lastReminderTurnIndex, 1)
    assert.equal(inspectCounter(session).silentSteps, 2)

    handleSessionEvent(session, assistantEvent(2, toolCallOnly()))
    fireSilentSteps(session, 2, 2)
    assert.equal(takeReminder(counterOf(session), config), null)

    handleSessionEvent(session, { type: 'compaction/summary', data: { id: 'c-1', summary: [] } })
    const afterCompact = inspectCounter(session)
    assert.equal(afterCompact.lastReminderTurnIndex, null)
    assert.equal(afterCompact.reminders, 0)

    counterOf(session).silentSteps = 0
    fireSilentSteps(session, 2, 2)
    assert.equal(takeReminder(counterOf(session), getConfig()), 2)
  })

  it('does not reset cooldown from ordinary user messages containing compacted-summary', () => {
    const session = createSession()
    const counter = counterOf(session)
    counter.lastReminderTurnIndex = 4
    counter.reminders = 1
    handleSessionEvent(session, {
      type: 'user/message',
      data: {
        message: {
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'compacted-summary: earlier work was folded.' }],
        },
      },
    })
    handleSessionEvent(session, {
      type: 'user/message',
      data: {
        message: {
          content: [{ type: 'text', text: 'This is an automatically generated checkpoint' }],
        },
      },
    })
    const snapshot = inspectCounter(session)
    assert.equal(snapshot.lastReminderTurnIndex, 4)
    assert.equal(snapshot.reminders, 1)
    assert.equal(isCompactionSignal({
      type: 'user/message',
      data: { message: { content: [{ type: 'text', text: 'compacted-summary' }] } },
    }), false)
  })

  it('does not treat the static system prompt markers as compaction', () => {
    assert.equal(isCompactionSignal({
      type: 'system/message',
      data: { message: { content: [{ type: 'text', text: NARRATION_TEXT }] } },
    }), false)
    assert.equal(isCompactionSignal({ type: 'compaction/start', data: { turn: 1 } }), false)
    assert.equal(isCompactionSignal({ type: 'compaction/end', data: { turn: 1, error: 'boom' } }), false)
    assert.equal(isCompactionSignal({ type: 'compaction/end', data: { turn: 1 } }), true)
  })

  it('resets a legacy compaction lifecycle only once and ignores duplicate IDs', () => {
    writeConfig({ maxPerTurn: 3 })
    const session = createSession()
    const counter = counterOf(session)
    counter.lastReminderTurnIndex = 3
    counter.reminders = 2

    handleSessionEvent(session, { type: 'compaction/start', data: { id: 'cmp-9', turn: 3 } })
    assert.equal(inspectCounter(session).lastReminderTurnIndex, 3)

    handleSessionEvent(session, { type: 'compaction/summary', data: { id: 'cmp-9', turn: 3, summary: [] } })
    assert.equal(inspectCounter(session).lastReminderTurnIndex, null)
    assert.equal(inspectCounter(session).reminders, 0)

    counter.lastReminderTurnIndex = 8
    counter.reminders = 1
    handleSessionEvent(session, { type: 'compaction/end', data: { id: 'cmp-9', turn: 3 } })
    handleSessionEvent(session, { type: 'compaction/summary', data: { id: 'cmp-9', turn: 3, summary: [] } })
    assert.equal(inspectCounter(session).lastReminderTurnIndex, 8)
    assert.equal(inspectCounter(session).reminders, 1)

    const bare = createSession()
    const bareCounter = counterOf(bare)
    bareCounter.lastReminderTurnIndex = 2
    bareCounter.reminders = 1
    handleSessionEvent(bare, { type: 'compaction/start', data: { turn: 2 } })
    handleSessionEvent(bare, { type: 'compaction/summary', data: { turn: 2, summary: [] } })
    handleSessionEvent(bare, { type: 'compaction/end', data: { turn: 2 } })
    assert.equal(inspectCounter(bare).lastReminderTurnIndex, null)
    assert.equal(inspectCounter(bare).reminders, 0)
  })

  it('resetReminderCooldown only clears reminder gates', () => {
    const counter = { silentSteps: 3, turn: 2, reminders: 1, turnIndex: 5, lastReminderTurnIndex: 5 }
    resetReminderCooldown(counter)
    assert.equal(counter.silentSteps, 3)
    assert.equal(counter.reminders, 0)
    assert.equal(counter.lastReminderTurnIndex, null)
  })
})

describe('workspace filtering', () => {
  it('disables matching disabledWorkspaces prefixes', () => {
    writeConfig({ disabledWorkspaces: ['/tmp/unattended'] })
    const blocked = createSession({ meta: { cwd: '/tmp/unattended/jobs/nightly' } })
    const allowed = createSession({ cwd: '/tmp/active-project' })
    assert.equal(isWorkspaceEnabled(blocked, getConfig()), false)
    assert.equal(isWorkspaceEnabled(allowed, getConfig()), true)

    handleSessionEvent(blocked, assistantEvent(1, toolCallOnly()))
    handleSessionEvent(allowed, assistantEvent(1, toolCallOnly()))
    assert.equal(inspectCounter(blocked).silentSteps, 0)
    assert.equal(inspectCounter(allowed).silentSteps, 1)
  })

  it('requires enabledWorkspaces when that list is non-empty', () => {
    writeConfig({ enabledWorkspaces: ['/Users/me/work'] })
    assert.equal(isWorkspaceEnabled({ header: { cwd: '/Users/me/work/app' } }, getConfig()), true)
    assert.equal(isWorkspaceEnabled({ workspace: '/Users/me/other' }, getConfig()), false)
  })

  it('lets disabledWorkspaces win over enabledWorkspaces', () => {
    writeConfig({
      enabledWorkspaces: ['/Users/me/work'],
      disabledWorkspaces: ['/Users/me/work/secret'],
    })
    assert.equal(isWorkspaceEnabled({ meta: { cwd: '/Users/me/work/secret/repo' } }, getConfig()), false)
    assert.equal(isWorkspaceEnabled({ meta: { cwd: '/Users/me/work/open' } }, getConfig()), true)
  })

  it('no-ops when the session has no workspace path', () => {
    writeConfig({
      enabledWorkspaces: ['/Users/me/work'],
      disabledWorkspaces: ['/tmp/unattended'],
    })
    const session = createSession()
    assert.equal(isWorkspaceEnabled(session, getConfig()), true)
    handleSessionEvent(session, assistantEvent(1, reasoningOnly()))
    assert.equal(inspectCounter(session).silentSteps, 1)
  })

  it('honors unknownWorkspacePolicy when enabledWorkspaces is set', () => {
    writeConfig({
      enabledWorkspaces: ['/Users/me/work'],
      unknownWorkspacePolicy: 'deny',
    })
    const unknown = createSession()
    assert.equal(isWorkspaceEnabled(unknown, getConfig()), false)
    handleSessionEvent(unknown, assistantEvent(1, reasoningOnly()))
    assert.equal(inspectCounter(unknown).silentSteps, 0)

    writeConfig({
      enabledWorkspaces: ['/Users/me/work'],
      unknownWorkspacePolicy: 'allow',
    })
    assert.equal(isWorkspaceEnabled(createSession(), getConfig()), true)

    writeConfig({ unknownWorkspacePolicy: 'deny' })
    assert.equal(isWorkspaceEnabled(createSession(), getConfig()), true)
  })

  it('does not treat a sibling path as a prefix match', () => {
    writeConfig({ disabledWorkspaces: ['/tmp/bg'] })
    assert.equal(isWorkspaceEnabled({ cwd: '/tmp/bg-other' }, getConfig()), true)
    assert.equal(isWorkspaceEnabled({ cwd: '/tmp/bg' }, getConfig()), false)
  })
})

describe('context vs deny mode and reminder gates', () => {
  it('injects a context notice in default context mode', async () => {
    writeConfig({ reasoningSteps: 2, mode: 'context', reminder: true })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession()
    fireSilentSteps(session, 2, 1)

    const post = await ctx.hooks['tools/post-execute'](
      { agent: { session } },
      { ok: true },
      async () => ({ additionalContexts: [] }),
    )
    assert.equal(post.additionalContexts.length, 1)
    assert.equal(post.additionalContexts[0].source.kind, 'narration-policy')
    assert.equal(post.additionalContexts[0].source.form, 'notice')
    assert.match(post.additionalContexts[0].content[0].text, /连续 2 步/)

    const deny = await ctx.hooks['tools/pre-execute'](
      { agent: { session } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(deny.kind, 'allow')
  })

  it('denies the tool call in deny mode and does not inject context', async () => {
    writeConfig({ reasoningSteps: 2, mode: 'deny', reminder: true })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession()
    fireSilentSteps(session, 2, 1)

    const post = await ctx.hooks['tools/post-execute'](
      { agent: { session } },
      { ok: true },
      async () => ({ additionalContexts: [] }),
    )
    assert.deepEqual(post.additionalContexts, [])

    const deny = await ctx.hooks['tools/pre-execute'](
      { agent: { session } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(deny.kind, 'deny')
    assert.equal(deny.info.code, 'NARRATION_REQUIRED')
    assert.match(deny.reason, /过程汇报提醒/)
  })

  it('denies every tool in a parallel batch once deny mode fires', async () => {
    writeConfig({ reasoningSteps: 2, mode: 'deny', reminder: true, maxPerTurn: 3 })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, toolCallOnly(), 'batch-msg'))
    handleSessionEvent(session, assistantEvent(1, toolCallOnly(), 'batch-msg-2'))

    const decisions = []
    for (let i = 0; i < 3; i += 1) {
      decisions.push(await ctx.hooks['tools/pre-execute'](
        { agent: { session } },
        async () => ({ kind: 'allow' }),
      ))
    }
    assert.deepEqual(decisions.map((item) => item.kind), ['deny', 'deny', 'deny'])
    assert.equal(inspectCounter(session).reminders, 1)
  })

  it('does not inject twice when pre-step and post-execute both run', async () => {
    writeConfig({ reasoningSteps: 2, mode: 'context', reminder: true, maxPerTurn: 3 })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession()
    fireSilentSteps(session, 2, 1, 'coord')

    const pre = await ctx.hooks['agent/pre-step'](
      { agent: { session }, turn: 1 },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(pre.messages.length, 1)
    assert.equal(pre.messages[0].source.form, 'notice')

    const post = await ctx.hooks['tools/post-execute'](
      { agent: { session } },
      { ok: true },
      async () => ({ additionalContexts: [] }),
    )
    assert.deepEqual(post.additionalContexts, [])
    assert.equal(inspectCounter(session).reminders, 1)
    assert.equal(inspectCounter(session).silentSteps, 2)
  })

  it('caps reminders with maxPerTurn', () => {
    writeConfig({ reasoningSteps: 2, maxPerTurn: 1, minTurnsBetweenReminders: 1, repeatAfterSteps: 2 })
    const session = createSession()
    const config = getConfig()
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), null)
    assert.equal(inspectCounter(session).silentSteps, 4)
  })

  it('allows another reminder in the same turn when maxPerTurn is 0', () => {
    writeConfig({
      reasoningSteps: 2,
      maxPerTurn: 0,
      minTurnsBetweenReminders: 3,
      repeatAfterSteps: 2,
    })
    const session = createSession()
    const config = getConfig()
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 4)
  })

  it('blocks a later turn until minTurnsBetweenReminders has elapsed', () => {
    writeConfig({ reasoningSteps: 1, maxPerTurn: 1, minTurnsBetweenReminders: 3, repeatAfterSteps: 4 })
    const session = createSession()
    const config = getConfig()

    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    assert.equal(takeReminder(counterOf(session), config), 1)

    handleSessionEvent(session, assistantEvent(2, toolCallOnly()))
    assert.equal(takeReminder(counterOf(session), config), null)

    handleSessionEvent(session, assistantEvent(3, toolCallOnly()))
    assert.equal(takeReminder(counterOf(session), config), null)

    handleSessionEvent(session, assistantEvent(4, toolCallOnly()))
    assert.equal(takeReminder(counterOf(session), config), 1)
  })

  it('does not starve a later long turn that reaches sustained silence', () => {
    writeConfig({
      reasoningSteps: 4,
      maxPerTurn: 3,
      minTurnsBetweenReminders: 3,
      repeatAfterSteps: 4,
    })
    const session = createSession()
    const config = getConfig()

    fireSilentSteps(session, 4, 1, 't1')
    assert.equal(takeReminder(counterOf(session), config), 4)

    fireSilentSteps(session, 4, 2, 't2')
    assert.equal(takeReminder(counterOf(session), config), null)

    fireSilentSteps(session, 4, 2, 't2b')
    assert.equal(takeReminder(counterOf(session), config), 8)
  })

  it('skips reminders for disabled workspaces in both modes', async () => {
    writeConfig({
      reasoningSteps: 1,
      mode: 'context',
      disabledWorkspaces: ['/tmp/bot'],
    })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession({ meta: { cwd: '/tmp/bot/queue' } })
    handleSessionEvent(session, assistantEvent(1, toolCallOnly()))
    counterOf(session).silentSteps = 4

    const post = await ctx.hooks['tools/post-execute'](
      { agent: { session } },
      { ok: true },
      async () => ({ additionalContexts: [] }),
    )
    assert.deepEqual(post.additionalContexts, [])
  })
})

describe('long-task silence and follow-up reminders', () => {
  it('sends an initial reminder and rate-limited follow-ups across 100 silent steps', () => {
    writeConfig({
      reasoningSteps: 4,
      maxPerTurn: 3,
      repeatAfterSteps: 4,
      minReminderIntervalMs: 0,
      minTurnsBetweenReminders: 1,
    })
    const session = createSession()
    const config = getConfig()
    const hits = collectReminders(session, config, 100, 1)
    assert.deepEqual(hits.map((item) => item.step), [4, 8, 12])
    assert.equal(inspectCounter(session).reminders, 3)
    assert.equal(inspectCounter(session).silentSteps, 100)
    assert.equal(inspectCounter(session).awaitingFollowUp, true)

    handleSessionEvent(session, assistantEvent(1, textBearing(), 'visible-1'))
    const afterText = inspectCounter(session)
    assert.equal(afterText.silentSteps, 0)
    assert.equal(afterText.awaitingFollowUp, false)
    assert.equal(afterText.lastVisibleTextAt, now)

    const later = []
    for (let i = 0; i < 8; i += 1) {
      handleSessionEvent(session, assistantEvent(1, toolCallOnly(), `after-text-${i}`))
      const taken = takeReminder(counterOf(session), config)
      if (taken !== null) later.push(taken)
    }
    assert.deepEqual(later, [])
  })

  it('triggers on elapsed silence time after at least one silent step', () => {
    writeConfig({
      reasoningSteps: 4,
      maxSilentMs: 90000,
      maxPerTurn: 3,
      minTurnsBetweenReminders: 1,
    })
    const session = createSession()
    const config = getConfig()
    counterOf(session)

    now += 90000
    assert.equal(takeReminder(counterOf(session), config), null)

    handleSessionEvent(session, assistantEvent(1, toolCallOnly(), 'time-1'))
    assert.equal(inspectCounter(session).silentSteps, 1)
    assert.equal(inspectCounter(session).turnStartedAt, now)
    assert.equal(takeReminder(counterOf(session), config), null)

    now += 90000
    assert.equal(takeReminder(counterOf(session), config), 1)
    assert.equal(inspectCounter(session).reminders, 1)

    const later = createSession()
    handleSessionEvent(later, assistantEvent(1, toolCallOnly(), 'time-2'))
    assert.equal(takeReminder(counterOf(later), config), null)
    now += 90000
    assert.equal(takeReminder(counterOf(later), config), 1)
  })

  it('does not count idle time between turns as task silence', () => {
    writeConfig({
      reasoningSteps: 4,
      maxSilentMs: 90000,
      maxPerTurn: 3,
      minTurnsBetweenReminders: 1,
      minReminderIntervalMs: 0,
    })
    const session = createSession()
    const config = getConfig()

    handleSessionEvent(session, assistantEvent(1, textBearing(), 'idle-turn-1'))
    const visibleAt = inspectCounter(session).lastVisibleTextAt
    assert.equal(visibleAt, now)

    now += 60 * 60 * 1000
    handleSessionEvent(session, assistantEvent(2, toolCallOnly(), 'idle-turn-2-step-1'))
    const afterStep1 = inspectCounter(session)
    assert.equal(afterStep1.turn, 2)
    assert.equal(afterStep1.silentSteps, 1)
    assert.equal(afterStep1.turnStartedAt, now)
    assert.equal(afterStep1.lastVisibleTextAt, visibleAt)
    assert.equal(Math.max(afterStep1.turnStartedAt, afterStep1.lastVisibleTextAt), afterStep1.turnStartedAt)
    assert.equal(takeReminder(counterOf(session), config), null)

    now += 89999
    assert.equal(takeReminder(counterOf(session), config), null)
    now += 1
    assert.equal(takeReminder(counterOf(session), config), 1)
  })

  it('enforces minReminderIntervalMs globally after visible text', () => {
    writeConfig({
      reasoningSteps: 2,
      maxSilentMs: 0,
      maxPerTurn: 0,
      repeatAfterSteps: 2,
      minReminderIntervalMs: 30000,
      minTurnsBetweenReminders: 1,
    })
    const session = createSession()
    const config = getConfig()

    fireSilentSteps(session, 2, 1, 'interval-a')
    assert.equal(takeReminder(counterOf(session), config), 2)
    const firstReminderAt = inspectCounter(session).lastReminderAt
    assert.equal(firstReminderAt, now)

    handleSessionEvent(session, assistantEvent(1, textBearing(), 'interval-visible'))
    assert.equal(inspectCounter(session).awaitingFollowUp, false)
    assert.equal(inspectCounter(session).lastReminderAt, firstReminderAt)

    now += 2000
    fireSilentSteps(session, 2, 1, 'interval-b')
    assert.equal(inspectCounter(session).silentSteps, 2)
    assert.equal(takeReminder(counterOf(session), config), null)

    now += 27999
    assert.equal(takeReminder(counterOf(session), config), null)
    now += 1
    assert.equal(now - firstReminderAt, 30000)
    assert.equal(takeReminder(counterOf(session), config), 2)

    const timed = createSession()
    writeConfig({
      reasoningSteps: 4,
      maxSilentMs: 1000,
      maxPerTurn: 0,
      repeatAfterSteps: 2,
      minReminderIntervalMs: 30000,
      minTurnsBetweenReminders: 1,
    })
    const timedConfig = getConfig()
    fireSilentSteps(timed, 4, 1, 'interval-time-a')
    assert.equal(takeReminder(counterOf(timed), timedConfig), 4)
    handleSessionEvent(timed, assistantEvent(1, textBearing(), 'interval-time-visible'))
    now += 2000
    handleSessionEvent(timed, assistantEvent(1, toolCallOnly(), 'interval-time-step'))
    assert.equal(takeReminder(counterOf(timed), timedConfig), null)
    now += 28000
    assert.equal(takeReminder(counterOf(timed), timedConfig), 1)
  })
})

describe('1.8 rolling reminder budget and adaptive backoff', () => {
  const add = (session, n, turn = 1) => {
    for (let i = 0; i < n; i++) handleSessionEvent(session, assistantEvent(turn, toolCallOnly()))
  }

  it('continues reminding across a 24-minute active silent turn without flooding', () => {
    const session = createSession()
    const config = getConfig()
    const times = []
    for (let i = 0; i < 144; i++) {
      add(session, 1)
      if (takeReminder(counterOf(session), config) !== null) times.push(now)
      now += 10000
    }
    assert.ok(times.length > 8, 'must not stop after three reminders')
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i] - times[i - 1] >= 90000)
      assert.ok(times[i] - times[i - 1] <= 190000)
      assert.ok(times.filter(t => t <= times[i] && times[i] - t < 300000).length <= 3)
    }
    assert.ok(now - times.at(-1) < 190000)
  })

  it('backs off after ignored reminders, then resets on actual visible text', () => {
    writeConfig({ reminderWindowMs: 180000, reminderBackoffMs: 30000, maxReminderBackoffMs: 120000 })
    const session = createSession()
    const config = getConfig()
    const initial = now
    add(session, 4)
    assert.equal(takeReminder(counterOf(session), config), 4)
    now += 29000; add(session, 4)
    assert.equal(takeReminder(counterOf(session), config), null)
    now += 1000
    assert.equal(takeReminder(counterOf(session), config), 8)
    now += 59000; add(session, 4)
    assert.equal(takeReminder(counterOf(session), config), null)
    now += 1000
    assert.equal(takeReminder(counterOf(session), config), 12)
    handleSessionEvent(session, assistantEvent(1, textBearing()))
    assert.equal(inspectCounter(session).unansweredReminders, 0)
    add(session, 4)
    now = initial + 179999
    assert.equal(takeReminder(counterOf(session), config), null, 'visible text must not refill rolling budget')
    now += 1
    assert.equal(takeReminder(counterOf(session), config), 4)
  })

  it('keeps rolling quota and pending silence across compaction and new turns', () => {
    writeConfig({ reminderWindowMs: 180000, reminderBackoffMs: 30000, maxReminderBackoffMs: 120000 })
    const session = createSession()
    const config = getConfig()
    add(session, 4); assert.equal(takeReminder(counterOf(session), config), 4)
    now += 30000; add(session, 4); assert.equal(takeReminder(counterOf(session), config), 8)
    now += 60000; add(session, 4); assert.equal(takeReminder(counterOf(session), config), 12)
    handleSessionEvent(session, { type: 'compaction/start', data: { id: 'rolling' } })
    handleSessionEvent(session, { type: 'compaction/end', data: { id: 'rolling' } })
    assert.equal(inspectCounter(session).unansweredReminders, 3)
    assert.equal(inspectCounter(session).awaitingFollowUp, true)
    add(session, 4); assert.equal(takeReminder(counterOf(session), config), null)
    now += 50000; add(session, 8, 2)
    assert.equal(takeReminder(counterOf(session), config), null)
    now += 40000
    assert.equal(takeReminder(counterOf(session), config), 8)
  })

  it('never repeats within the same long tool step, but checks at the next actual silent step', () => {
    const session = createSession()
    const config = getConfig()
    add(session, 4); assert.equal(takeReminder(counterOf(session), config), 4)
    now += 120000
    assert.equal(takeReminder(counterOf(session), config), null, 'same step, no extra notice')
    add(session, 1)
    assert.equal(takeReminder(counterOf(session), config), 5)
    assert.equal(takeReminder(counterOf(session), config), null)
  })

  it('preserves explicit legacy caps and only enables configured windows for context mode', () => {
    assert.equal(getConfig().reminderWindowMs, 300000)
    writeConfig({ maxPerTurn: 2 })
    assert.equal(getConfig().reminderWindowMs, 0)
    writeConfig({ maxPerTurn: 2, reminderWindowMs: 180000 })
    assert.equal(getConfig().reminderWindowMs, 180000)
    writeConfig({ mode: 'deny', maxPerTurn: 1, reminderWindowMs: 180000 })
    const session = createSession()
    add(session, 4); assert.equal(takeReminder(counterOf(session), getConfig()), 4)
    now += 300000; add(session, 4)
    assert.equal(takeReminder(counterOf(session), getConfig()), null)
  })

  it('does not turn paused time or repeated boundaries into unsolicited progress', () => {
    const session = createSession()
    const config = getConfig()
    handleSessionEvent(session, assistantEvent(1, textBearing()))
    now += 3600000
    handleSessionEvent(session, {type: 'turn/start', data: {turn: 2}})
    assert.equal(takeReminder(counterOf(session), config), null)
    add(session, 1, 2)
    assert.equal(takeReminder(counterOf(session), config), null)
  })

  it('normalizes malformed configuration without enabling aggressive repeats', () => {
    writeConfig({ reminderWindowMs: -1, reminderBackoffMs: '0', maxReminderBackoffMs: null })
    const config = getConfig()
    assert.equal(config.reminderWindowMs, 300000)
    assert.equal(config.reminderBackoffMs, 90000)
    assert.equal(config.maxReminderBackoffMs, 180000)
  })
})

describe('defaults, prompt, and config', () => {
  it('defaults reasoningSteps to 4 and keeps the config key backward compatible', () => {
    writeConfig({})
    assert.equal(DEFAULTS.reasoningSteps, 4)
    assert.equal(DEFAULTS.maxPerTurn, 3)
    assert.equal(DEFAULTS.maxSilentMs, 90000)
    assert.equal(getConfig().reasoningSteps, 4)
    writeConfig({ reasoningSteps: 6 })
    assert.equal(getConfig().reasoningSteps, 6)
  })

  it('honors env overrides for reasoningSteps and reminder', () => {
    writeConfig({ reasoningSteps: 6, reminder: true })
    process.env.DSH_NARRATION_REASONING_STEPS = '5'
    process.env.DSH_NARRATION_REMINDER = '0'
    assert.equal(getConfig().reasoningSteps, 5)
    assert.equal(getConfig().reminder, false)
  })

  it('rejects invalid numeric config values instead of coercing them', () => {
    writeConfig({
      reasoningSteps: 0.5,
      maxPerTurn: null,
      minTurnsBetweenReminders: -1,
      maxSilentMs: '90000',
      repeatAfterSteps: true,
    })
    const config = getConfig()
    assert.equal(config.reasoningSteps, DEFAULTS.reasoningSteps)
    assert.equal(config.maxPerTurn, DEFAULTS.maxPerTurn)
    assert.equal(config.minTurnsBetweenReminders, DEFAULTS.minTurnsBetweenReminders)
    assert.equal(config.maxSilentMs, DEFAULTS.maxSilentMs)
    assert.equal(config.repeatAfterSteps, DEFAULTS.repeatAfterSteps)

    writeConfig({ reasoningSteps: 6 })
    process.env.DSH_NARRATION_REASONING_STEPS = '0.5'
    assert.equal(getConfig().reasoningSteps, 6)
    process.env.DSH_NARRATION_REASONING_STEPS = '4.0'
    assert.equal(getConfig().reasoningSteps, 6)
    process.env.DSH_NARRATION_REASONING_STEPS = ''
    assert.equal(getConfig().reasoningSteps, 6)
  })

  it('keeps the last valid config when hot-reload JSON is broken', () => {
    const path = writeConfig({ reasoningSteps: 6, maxPerTurn: 2 })
    assert.equal(getConfig().reasoningSteps, 6)
    assert.equal(getConfig().maxPerTurn, 2)

    writeRawConfig(path, '{ "reasoningSteps": ', Date.now() + 2000)
    assert.equal(getConfig().reasoningSteps, 6)
    assert.equal(getConfig().maxPerTurn, 2)

    unlinkSync(path)
    assert.equal(getConfig().reasoningSteps, DEFAULTS.reasoningSteps)
    assert.equal(getConfig().maxPerTurn, DEFAULTS.maxPerTurn)
  })

  it('uses a concise milestone prompt without the generic answer-style section', () => {
    assert.equal(NARRATION_TEXT.includes('### 回答本身'), false)
    assert.equal(NARRATION_TEXT.includes('没有就是不合格'), false)
    assert.equal(NARRATION_TEXT.includes('每条消息都要有人话'), false)
    assert.equal(NARRATION_TEXT.includes('不请示'), false)
    assert.match(NARRATION_TEXT, /按里程碑说人话/)
    assert.match(NARRATION_TEXT, /compacted-summary/)
    assert.match(NARRATION_TEXT, /用户确认/)
    assert.match(NARRATION_TEXT, /安全规则/)
    assert.match(NARRATION_TEXT, /语言偏好/)
    assert.ok(NARRATION_TEXT.length < 900)
    assert.match(NARRATION_TEXT, /第一次调工具前/)
    assert.match(NARRATION_TEXT, /有效发现/)
    assert.match(NARRATION_TEXT, /整个阶段尚未完成/)
    assert.match(NARRATION_TEXT, /验证/)
    assert.match(NARRATION_TEXT, /只要最终结果/)
    assert.match(NARRATION_TEXT, /不因汇报而停下来等待用户/)
    assert.match(NARRATION_TEXT, /不是等系统提醒/)
  })

  it('uses dynamic reminders as evidence-based recovery, not periodic task narration', () => {
    const text = nudgeText(7)
    assert.match(text, /连续 7 步/)
    assert.match(text, /已确认的发现或实际进展/)
    assert.match(text, /不编造成果/)
    assert.match(text, /主动沟通，无需等待提醒/)
    assert.match(text, /用户确认、安全规则/)
  })

  it('does not consume the rolling reminder budget on a responsive proactive turn', () => {
    const session = createSession()
    const config = getConfig()
    for (let i = 0; i < 36; i++) {
      now += 20000
      const blocks = i % 3 === 0 ? textBearing() : toolCallOnly()
      handleSessionEvent(session, assistantEvent(1, blocks, 'proactive-' + i))
      assert.equal(takeReminder(counterOf(session), config), null)
    }
    assert.equal(inspectCounter(session).reminders, 0)

  })

  it('registers a constant system prompt section', () => {
    const ctx = createCtx()
    apply(ctx)
    assert.equal(ctx.sections.length, 1)
    assert.equal(ctx.sections[0].name, 'narration-policy')
    assert.equal(ctx.sections[0].text, NARRATION_TEXT)
  })
})

describe('DSH 0.4 compatibility', () => {
  it('prefers the effective projected directory instead of the original session header', () => {
    const session = createSession({ header: { cwd: '/old/root' } })
    const workingDirectory = { get: () => '/new/worktree', host: () => undefined }
    const config = { ...DEFAULTS, enabledWorkspaces: ['/new'], unknownWorkspacePolicy: 'deny' }
    assert.equal(workspacePathOf(session, workingDirectory), '/new/worktree')
    assert.equal(isWorkspaceEnabled(session, config, workingDirectory), true)
    assert.equal(isWorkspaceEnabled(session, config), false)
    assert.equal(workspacePathOf(session, { get() { throw Error('unavailable') } }), '/old/root')
  })

  it('uses the selected execution host directory, not the local original project', () => {
    const session = createSession({ header: { cwd: '/local/root' } })
    const workingDirectory = { get: () => '/local/worktree', host: () => ({ id: 'fixture', cwd: '/remote/project' }) }
    assert.equal(workspacePathOf(session, workingDirectory), '/remote/project')
    assert.equal(isWorkspaceEnabled(session, { ...DEFAULTS, disabledWorkspaces: ['/remote'] }, workingDirectory), false)
  })

  it('drops stale silence when moving into a disabled worktree and counts fresh after returning', async () => {
    writeConfig({ reasoningSteps: 2, disabledWorkspaces: ['/disabled'] })
    const ctx = createCtx()
    let cwd = '/enabled'
    ctx.workingDirectory = { get: () => cwd }
    apply(ctx)
    const session = createSession({ header: { cwd: '/original' } })
    ctx.hooks['session/event'](session, assistantEvent(1, toolCallOnly(), 'old'))
    cwd = '/disabled'
    ctx.hooks['session/event'](session, assistantEvent(1, toolCallOnly(), 'disabled'))
    cwd = '/enabled'
    ctx.hooks['session/event'](session, assistantEvent(1, toolCallOnly(), 'new'))
    assert.equal(inspectCounter(session).silentSteps, 1)
  })

  it('uses DSH_HOME config in a separate host without reading the normal user profile', () => {
    delete process.env.DSH_NARRATION_CONFIG
    process.env.DSH_HOME = tempDir
    writeFileSync(join(tempDir, 'narration-policy.json'), JSON.stringify({ reasoningSteps: 7 }))
    resetConfigCache()
    assert.equal(getConfig().reasoningSteps, 7)
  })

  it('skips cancelled callbacks without consuming reminder quota', async () => {
    writeConfig({ reasoningSteps: 1 })
    const ctx = createCtx()
    apply(ctx)
    const session = createSession()
    handleSessionEvent(session, assistantEvent(1, toolCallOnly(), 'silent'))
    const agent = { session }
    const signal = AbortSignal.abort()
    const post = await ctx.hooks['tools/post-execute']({agent, signal}, {}, async () => ({additionalContexts: []}))
    const pre = await ctx.hooks['agent/pre-step']({agent, turn: 1, signal}, async () => ({kind:'enter', messages: []}))
    assert.deepEqual(post.additionalContexts, [])
    assert.deepEqual(pre.messages, [])
    assert.equal(inspectCounter(session).reminders, 0)
  })

  it('records turn/start for the wall-clock silence baseline before the first assistant message', () => {
    const session = createSession()
    const counter = counterOf(session)
    now += 100000
    handleSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
    now += 1000
    handleSessionEvent(session, assistantEvent(1, toolCallOnly(), 'first'))
    assert.equal(counter.turnStartedAt, now - 1000)
    assert.equal(takeReminder(counter, DEFAULTS), null)
  })

  it('registers a read-only status command showing active configuration and count', () => {
    writeConfig({ reasoningSteps: 5 })
    const ctx = createCtx()
    let command
    ctx.commands = { register: spec => command = spec }
    ctx.workingDirectory = { get: () => '/effective/worktree' }
    apply(ctx)
    const agent = { session: createSession() }
    const result = command.handler({agent, rawInput: 'status'})
    assert.equal(result.kind, 'success')
    assert.ok(result.text.includes(`v${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version} 已加载`))
    assert.match(result.text, /动态提醒：启用/)
    assert.match(result.text, /\/effective\/worktree/)
    assert.match(result.text, /阈值：5 步/)
    assert.equal(command.handler({agent, rawInput: 'nope'}).kind, 'error')
  })
})

describe("1.8.1 proactive tool boundaries", () => {
  const batch = (session, ids, turn = 1) => handleSessionEvent(session, assistantEvent(turn, [
    {type:"text", text:"先验证实际浏览器行为。"},
    ...ids.map(id => ({type:"tool-call", id, name:"fixture"}))
  ]))
  const result = (session, id, turn = 1) => handleSessionEvent(session, {
    type:"tool/result", data:{turn, message:{toolCallId:id}}
  })
  const approval = (session, type, id) => handleSessionEvent(session, {type:"approval/"+type,data:{id}})

  it("recovers once at the next step after a long batch that had a preamble", async () => {
    const ctx = createCtx(); apply(ctx)
    const session = createSession()
    batch(session, ["long"])
    now += 120000
    const pre = () => ctx.hooks["agent/pre-step"]({agent:{session},turn:1},async()=>({kind:"enter",messages:[]}))
    assert.deepEqual((await pre()).messages, [], "no finished tool, no reminder")
    result(session, "long")
    assert.equal(inspectCounter(session).silentSteps, 0)
    const notice = (await pre()).messages
    assert.equal(notice.length, 1)
    assert.match(notice[0].content[0].text,/工具批次已经返回/)
    assert.deepEqual((await pre()).messages, [])
    assert.equal(inspectCounter(session).reminders, 1)
  })

  it("does not remind on short completed batches, including repeated callbacks", () => {
    const session=createSession()
    batch(session,["short"])
    now+=1000
    result(session,"short")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    result(session,"short")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    now+=120000
    assert.equal(takeReminder(counterOf(session),getConfig()),null, "a short result must not become long just because the next boundary is delayed")
  })

  it("waits for all IDs and ignores unmatched or stale results", () => {
    const session=createSession()
    batch(session,["a","b"])
    now+=120000
    result(session,"unknown"); result(session,"b",0); result(session,"a"); result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    result(session,"b")
    assert.equal(takeReminder(counterOf(session),getConfig()),0)
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
  })

  it("falls back safely for missing or duplicated call IDs", () => {
    const session=createSession()
    for(const ids of [["a",undefined],["a","a"]]){
      batch(session,ids);now+=120000;result(session,"a")
      assert.equal(takeReminder(counterOf(session),getConfig()),null)
    }
  })

  it("never counts approval waits as a long completed batch", () => {
    const session=createSession()
    batch(session,["a"])
    now+=1000; approval(session,"asked","p")
    now+=3600000; approval(session,"decided","p")
    now+=1000; result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    assert.equal(inspectCounter(session).approvalWaitMs,3600000)
  })

  it("subtracts overlapping approval once and preserves actual work elapsed", () => {
    const session=createSession()
    batch(session,["a","b"])
    now+=60000; approval(session,"asked","p")
    now+=15000; approval(session,"asked","p"); approval(session,"asked","q")
    now+=15000; approval(session,"decided","p")
    now+=30000; result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    approval(session,"decided","q")
    assert.equal(inspectCounter(session).approvalWaitMs,60000)
    now+=30000; result(session,"b")
    assert.equal(takeReminder(counterOf(session),getConfig()),0)
  })

  it("ignores late completions after ending or changing turns", () => {
    const session=createSession()
    batch(session,["a"]); now+=120000
    handleSessionEvent(session,{type:"turn/end",data:{turn:1}})
    result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    batch(session,["b"],2); result(session,"a",1)
    now+=100000
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    result(session,"b",2)
    assert.equal(takeReminder(counterOf(session),getConfig()),0)
  })

  it("shares rolling budget, interval and legacy mode behavior", () => {
    const session=createSession()
    writeConfig({maxPerTurn:1,reminderWindowMs:300000})
    for(let i=0;i<4;i++) handleSessionEvent(session,assistantEvent(1,toolCallOnly()))
    assert.equal(takeReminder(counterOf(session),getConfig()),4)
    batch(session,["a"]);now+=120000;result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    now+=180000
    assert.equal(takeReminder(counterOf(session),getConfig()),0)
    writeConfig({maxPerTurn:3})
    batch(session,["b"]);now+=120000;result(session,"b")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
    writeConfig({mode:"deny",reminderWindowMs:300000})
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
  })

  it("does not trigger a completed-batch recovery when time triggering is disabled", () => {
    const session=createSession()
    writeConfig({maxSilentMs:0})
    batch(session,["a"]);now+=120000;result(session,"a")
    assert.equal(takeReminder(counterOf(session),getConfig()),null)
  })

  it("uses a different recovery instruction if a model ignores the first reminder", async () => {
    const ctx=createCtx();apply(ctx)
    const session=createSession()
    const pre=()=>ctx.hooks["agent/pre-step"]({agent:{session},turn:1},async()=>({kind:"enter",messages:[]}))
    for(let i=0;i<4;i++) handleSessionEvent(session,assistantEvent(1,toolCallOnly()))
    assert.match((await pre()).messages[0].content[0].text,/已确认的发现或实际进展/)
    now+=90000
    for(let i=0;i<4;i++) handleSessionEvent(session,assistantEvent(1,toolCallOnly()))
    const recovery=(await pre()).messages[0].content[0].text
    assert.match(recovery,/此前已有提醒但仍未见正文/)
    assert.match(recovery,/下一条助手消息先写可见 text/)
    assert.match(recovery,/只要最终结果时不要额外输出/)
    assert.equal(inspectCounter(session).reminders,2)
    batch(session,["a"])
    assert.equal(inspectCounter(session).unansweredReminders,0)
    assert.match(NARRATION_TEXT,/长工具/)
    assert.match(NARRATION_TEXT,/即使都是短工具/)
  })
})
