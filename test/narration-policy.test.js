import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULTS,
  NARRATION_TEXT,
  apply,
  applyTurn,
  counterOf,
  getConfig,
  handleSessionEvent,
  inspectCounter,
  isCompactionSignal,
  isSilentStep,
  isWorkspaceEnabled,
  resetConfigCache,
  resetReminderCooldown,
  takeReminder,
} from '../index.js'

const ORIGINAL_ENV = {
  DSH_NARRATION_CONFIG: process.env.DSH_NARRATION_CONFIG,
  DSH_NARRATION_REASONING_STEPS: process.env.DSH_NARRATION_REASONING_STEPS,
  DSH_NARRATION_REMINDER: process.env.DSH_NARRATION_REMINDER,
}

let tempDir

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

function assistantEvent(turn, blocks) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      message: { content: blocks },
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

async function fireSilentSteps(session, count, startTurn = 1) {
  for (let i = 0; i < count; i += 1) {
    handleSessionEvent(session, assistantEvent(startTurn, toolCallOnly()))
  }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dsh-narration-'))
  delete process.env.DSH_NARRATION_REASONING_STEPS
  delete process.env.DSH_NARRATION_REMINDER
  writeConfig({})
})

afterEach(() => {
  restoreEnv()
  resetConfigCache()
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
    const counter = { silentSteps: 3, turn: 4, reminders: 1, turnIndex: 2, lastReminderTurnIndex: 2 }
    assert.equal(applyTurn(counter, undefined), false)
    assert.deepEqual(counter, {
      silentSteps: 3,
      turn: 4,
      reminders: 1,
      turnIndex: 2,
      lastReminderTurnIndex: 2,
    })
  })
})

describe('cooldown and compaction reset', () => {
  it('honors minTurnsBetweenReminders until compaction clears the cooldown', () => {
    writeConfig({ reasoningSteps: 2, minTurnsBetweenReminders: 3, maxPerTurn: 1 })
    const session = createSession()
    const config = getConfig()

    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    assert.equal(inspectCounter(session).lastReminderTurnIndex, 1)

    handleSessionEvent(session, assistantEvent(2, toolCallOnly()))
    fireSilentSteps(session, 2, 2)
    assert.equal(takeReminder(counterOf(session), config), null)

    handleSessionEvent(session, { type: 'compaction/summary', data: { summary: [] } })
    const afterCompact = inspectCounter(session)
    assert.equal(afterCompact.lastReminderTurnIndex, null)
    assert.equal(afterCompact.reminders, 0)

    counterOf(session).silentSteps = 0
    fireSilentSteps(session, 2, 2)
    assert.equal(takeReminder(counterOf(session), getConfig()), 2)
  })

  it('resets cooldown from compacted-summary markers on user messages', () => {
    const session = createSession()
    const counter = counterOf(session)
    counter.lastReminderTurnIndex = 4
    counter.reminders = 1
    handleSessionEvent(session, {
      type: 'user/message',
      data: {
        message: {
          content: [{ type: 'text', text: 'compacted-summary: earlier work was folded.' }],
        },
      },
    })
    const snapshot = inspectCounter(session)
    assert.equal(snapshot.lastReminderTurnIndex, null)
    assert.equal(snapshot.reminders, 0)
  })

  it('does not treat the static system prompt markers as compaction', () => {
    assert.equal(isCompactionSignal({
      type: 'system/message',
      data: { message: { content: [{ type: 'text', text: NARRATION_TEXT }] } },
    }), false)
    assert.equal(isCompactionSignal({ type: 'compaction/start', data: { turn: 1 } }), true)
    assert.equal(isCompactionSignal({ type: 'compaction/end', data: { turn: 1, error: 'boom' } }), false)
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

  it('caps reminders with maxPerTurn', () => {
    writeConfig({ reasoningSteps: 2, maxPerTurn: 1, minTurnsBetweenReminders: 1 })
    const session = createSession()
    const config = getConfig()
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), null)
  })

  it('allows another reminder in the same turn when maxPerTurn is 0', () => {
    writeConfig({ reasoningSteps: 2, maxPerTurn: 0, minTurnsBetweenReminders: 3 })
    const session = createSession()
    const config = getConfig()
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
    fireSilentSteps(session, 2, 1)
    assert.equal(takeReminder(counterOf(session), config), 2)
  })

  it('blocks a later turn until minTurnsBetweenReminders has elapsed', () => {
    writeConfig({ reasoningSteps: 1, maxPerTurn: 1, minTurnsBetweenReminders: 3 })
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

describe('defaults, prompt, and config', () => {
  it('defaults reasoningSteps to 4 and keeps the config key backward compatible', () => {
    writeConfig({})
    assert.equal(DEFAULTS.reasoningSteps, 4)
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

  it('uses a concise milestone prompt without the generic answer-style section', () => {
    assert.equal(NARRATION_TEXT.includes('### 回答本身'), false)
    assert.equal(NARRATION_TEXT.includes('没有就是不合格'), false)
    assert.equal(NARRATION_TEXT.includes('每条消息都要有人话'), false)
    assert.match(NARRATION_TEXT, /按里程碑说人话/)
    assert.match(NARRATION_TEXT, /compacted-summary/)
    assert.ok(NARRATION_TEXT.length < 700)
  })

  it('registers a constant system prompt section', () => {
    const ctx = createCtx()
    apply(ctx)
    assert.equal(ctx.sections.length, 1)
    assert.equal(ctx.sections[0].name, 'narration-policy')
    assert.equal(ctx.sections[0].text, NARRATION_TEXT)
  })
})
