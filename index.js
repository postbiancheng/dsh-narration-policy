/**
 * narration-policy — 让助手在长对话里按里程碑说人话，而不是逐步解说。
 *
 * 两层：
 *  1) 静态：向系统提示追加一段输出约定（逐字节恒定，不破坏前缀缓存）。
 *  2) 提醒：连续若干步没有非空正文、且只有思考或工具调用后，在该步工具执行完、
 *     下一步开始前，塞一条带 source 标记的上下文消息（不会被渲染成用户气泡，
 *     也不会像 deny 那样显示成 Error:）。
 *
 * 基于 MIT 上游 hentai-joshu/dsh-narration-policy 优化。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

export const name = 'narration-policy'
export const inject = ['systemPrompt']

const SECTION_NAME = 'narration-policy'
const SECTION_ORDER = 9000

export const NARRATION_TEXT = `## 过程汇报（Preamble）

### 按里程碑说人话

- 只在有意义的节点用一两句中文说明：开始新方向、从阅读/排查转到改代码、遇到错误或卡住、完成一个阶段。
- 说明和这次工具调用写在同一条消息里；进入下一阶段时，再补一句看到了什么、接着怎么办。
- 连续重复的读取、搜索、核对不必逐步解说。不要攒到最后统一汇总。
- 不写「现在我来看看」「让我检查一下」这类空话，也不为还没做的事提前汇报。不请示、不寒暄、不复述这段对话本身。
- 这条贯穿整个会话：长对话、上下文被压缩之后、连续多步操作时同样适用。

### 压缩后重新对一遍

- 如果对话里出现「This is an automatically generated checkpoint」或「compacted-summary」这类标记，说明前面一段历史刚被压缩成摘要。看到它后，下一条消息先用一两句中文说明接下来要做什么，再调工具。`

export const DEFAULTS = {
  // 连续多少步「没有正文、只有思考或工具调用」后提醒一次（一步 = 一条 assistant 消息）
  reasoningSteps: 4,
  // 同一个回合里最多提醒几次（默认 1 次，避免长回合反复占上下文）；设 0 表示不限制
  maxPerTurn: 1,
  // 两次提醒之间至少隔几个回合（默认 3；提醒会留在历史里，压缩前一直占上下文）
  minTurnsBetweenReminders: 3,
  // 'context' = 不打断工具，只在下一步注入一条提醒（默认，无 Error）
  // 'deny'    = 直接拒绝工具调用（会显示成 Error:，仅在需要强约束时打开）
  mode: 'context',
  reminder: true,
  // 工作区过滤：路径前缀匹配。拿不到 session 工作区时不过滤。
  disabledWorkspaces: [],
  enabledWorkspaces: [],
}

const COMPACTION_MARKERS = [
  'This is an automatically generated checkpoint',
  'compacted-summary',
]

let configCache = { path: '', mtime: -1, value: DEFAULTS }

function configPath() {
  return process.env.DSH_NARRATION_CONFIG ?? join(homedir(), '.dsh', 'narration-policy.json')
}

function toInt(value, fallback, min) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < min) return fallback
  return Math.floor(n)
}

function toStringArray(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
}

export function resetConfigCache() {
  configCache = { path: '', mtime: -1, value: DEFAULTS }
}

export function getConfig() {
  const path = configPath()
  let mtime
  try {
    mtime = statSync(path).mtimeMs
  } catch {
    // 文件不存在：回落到默认值
    configCache = { path, mtime: -1, value: DEFAULTS }
  }
  if (mtime !== undefined && (path !== configCache.path || mtime !== configCache.mtime)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      configCache = { path, mtime, value: { ...DEFAULTS, ...parsed } }
    } catch {
      // JSON 非法：也记住这个 mtime，避免每次调用都重读重解析
      configCache = { path, mtime, value: DEFAULTS }
    }
  }
  const value = { ...configCache.value }
  value.reasoningSteps = toInt(value.reasoningSteps, DEFAULTS.reasoningSteps, 1)
  value.maxPerTurn = toInt(value.maxPerTurn, DEFAULTS.maxPerTurn, 0)
  value.minTurnsBetweenReminders = toInt(value.minTurnsBetweenReminders, DEFAULTS.minTurnsBetweenReminders, 1)
  if (value.mode !== 'context' && value.mode !== 'deny') value.mode = DEFAULTS.mode
  if (typeof value.reminder !== 'boolean') value.reminder = DEFAULTS.reminder
  value.disabledWorkspaces = toStringArray(value.disabledWorkspaces)
  value.enabledWorkspaces = toStringArray(value.enabledWorkspaces)
  const envSteps = Number(process.env.DSH_NARRATION_REASONING_STEPS)
  if (Number.isFinite(envSteps) && envSteps > 0) value.reasoningSteps = Math.floor(envSteps)
  if (process.env.DSH_NARRATION_REMINDER === '0') value.reminder = false
  return value
}

/* ---------- 会话计数 ---------- */

const counters = new WeakMap()

export function counterOf(session) {
  let counter = counters.get(session)
  if (counter === undefined) {
    counter = { silentSteps: 0, turn: undefined, reminders: 0, turnIndex: 0, lastReminderTurnIndex: null }
    counters.set(session, counter)
  }
  return counter
}

export function inspectCounter(session) {
  return { ...counterOf(session) }
}

function sessionOf(agent) {
  return agent?.session ?? agent
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

export function workspacePathOf(session) {
  if (session == null || typeof session !== 'object') return undefined
  const meta = session.meta
  const header = session.header
  return firstNonEmptyString(
    session.cwd,
    session.workspace,
    session.workspacePath,
    meta?.cwd,
    meta?.workspace,
    meta?.workspacePath,
    header?.cwd,
    header?.workspace,
    header?.workspacePath,
  )
}

function normalizeWorkspacePath(value) {
  const trimmed = String(value).trim()
  if (trimmed === '') return ''
  try {
    return resolve(trimmed)
  } catch {
    return trimmed.replace(/[/\\]+$/, '')
  }
}

export function pathMatchesPrefix(workspace, prefix) {
  if (typeof workspace !== 'string' || typeof prefix !== 'string') return false
  const ws = normalizeWorkspacePath(workspace)
  const pre = normalizeWorkspacePath(prefix)
  if (ws === '' || pre === '') return false
  if (ws === pre) return true
  const boundary = pre.endsWith(sep) ? pre : pre + sep
  return ws.startsWith(boundary)
}

export function isWorkspaceEnabled(session, config = getConfig()) {
  const workspace = workspacePathOf(session)
  if (workspace === undefined) return true
  const disabled = Array.isArray(config?.disabledWorkspaces) ? config.disabledWorkspaces : []
  if (disabled.some((prefix) => pathMatchesPrefix(workspace, prefix))) return false
  const enabled = Array.isArray(config?.enabledWorkspaces) ? config.enabledWorkspaces : []
  if (enabled.length === 0) return true
  return enabled.some((prefix) => pathMatchesPrefix(workspace, prefix))
}

// 两次提醒之间至少隔 minTurnsBetweenReminders 个回合（提醒会留在历史里占上下文）
export function turnsGateOpen(counter, config) {
  if (counter.lastReminderTurnIndex === null) return true
  // 同一回合内由 maxPerTurn 管，不再受跨回合最小间隔限制
  if (counter.turnIndex === counter.lastReminderTurnIndex) return true
  return counter.turnIndex - counter.lastReminderTurnIndex >= config.minTurnsBetweenReminders
}

export function isTopLevel(session) {
  const meta = session?.meta
  if (meta === undefined) return true
  if (meta.origin === 'subagent') return false
  if (typeof meta.delegationDepth === 'number' && meta.delegationDepth > 0) return false
  return true
}

export function sessionEligible(session, config = getConfig()) {
  if (session === undefined) return false
  if (!isTopLevel(session)) return false
  return isWorkspaceEnabled(session, config)
}

// 共享判断：够不够格提醒。够格就「消费」这次额度并返回当时的沉默步数，否则返回 null。
// 这样 pre-step / post-execute / pre-execute 三个钩子不会重复提醒。
export function takeReminder(counter, config) {
  if (counter.silentSteps < config.reasoningSteps) return null
  if (config.maxPerTurn > 0 && counter.reminders >= config.maxPerTurn) return null
  if (!turnsGateOpen(counter, config)) return null
  const steps = counter.silentSteps
  counter.silentSteps = 0
  counter.reminders += 1
  counter.lastReminderTurnIndex = counter.turnIndex
  return steps
}

export function blocksOf(message) {
  const content = message?.content
  return Array.isArray(content) ? content : []
}

export function hasText(blocks) {
  return blocks.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
}

export function hasReasoning(blocks) {
  return blocks.some((block) => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '')
}

export function hasToolCall(blocks) {
  return blocks.some((block) => block?.type === 'tool-call')
}

// 没有非空 text，且这一步有思考或工具调用，就算一次沉默。
// 覆盖「只有 tool-call、没有 reasoning 块」的模型/步骤。
export function isSilentStep(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  if (hasText(blocks)) return false
  return hasReasoning(blocks) || hasToolCall(blocks)
}

export function applyTurn(counter, turn) {
  if (turn === undefined) return false
  if (turn !== counter.turn) {
    counter.turn = turn
    counter.turnIndex += 1
    counter.silentSteps = 0
    counter.reminders = 0
    return true
  }
  return false
}

export function recordAssistantStep(counter, blocks) {
  if (hasText(blocks)) {
    counter.silentSteps = 0
    return
  }
  if (isSilentStep(blocks)) counter.silentSteps += 1
}

export function resetReminderCooldown(counter) {
  counter.lastReminderTurnIndex = null
  counter.reminders = 0
}

function collectText(value, depth, out) {
  if (value == null || depth > 6) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, depth + 1, out)
    return
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') out.push(value.text)
    if (typeof value.summary === 'string') out.push(value.summary)
    if (value.content !== undefined) collectText(value.content, depth + 1, out)
    if (value.message !== undefined) collectText(value.message, depth + 1, out)
    if (value.data !== undefined) collectText(value.data, depth + 1, out)
    if (Array.isArray(value.summary)) collectText(value.summary, depth + 1, out)
  }
}

function eventText(event) {
  const parts = []
  collectText(event, 0, parts)
  return parts.join('\n')
}

export function isCompactionSignal(event) {
  try {
    const type = event?.type
    if (typeof type === 'string' && type.startsWith('compaction/')) {
      if (type === 'compaction/end' && event?.data?.error) return false
      return type === 'compaction/summary'
        || type === 'compaction/end'
        || type === 'compaction/prune'
        || type === 'compaction/start'
    }
    // 系统提示本身会提到这些标记，不能拿 system/message 当压缩信号。
    if (type === 'system/message') return false
    if (type !== 'user/message' && type !== 'assistant/message' && type !== undefined) return false
    const text = eventText(event)
    return COMPACTION_MARKERS.some((marker) => text.includes(marker))
  } catch {
    return false
  }
}

export function handleSessionEvent(session, event, config = getConfig()) {
  if (!sessionEligible(session, config)) return
  const counter = counterOf(session)
  if (isCompactionSignal(event)) {
    resetReminderCooldown(counter)
  }
  if (event?.type !== 'assistant/message') return
  const blocks = blocksOf(event.data?.message)
  if (blocks.length === 0) return
  applyTurn(counter, event.data?.turn)
  recordAssistantStep(counter, blocks)
}

/* ---------- 提醒消息 ---------- */

export function nudgeText(steps) {
  return `过程汇报提醒：你已连续 ${steps} 步没有留下文字。`
    + '请在当前节点用一两句中文说明接下来要做什么、为什么，把说明和这次工具调用写在同一条消息里。'
    + '之后按里程碑汇报即可：换方向、开始改代码、卡住或完成阶段时再说；连续重复的读取或搜索不必逐步解说。'
}

export function noticeMessage(steps) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: nudgeText(steps) }],
    source: Object.freeze({ kind: SECTION_NAME, form: 'notice', summary: '过程汇报提醒' }),
  }
}

export function apply(ctx) {
  ctx.effect(
    () => ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: NARRATION_TEXT }),
    'narration-policy.section()',
  )

  ctx.on('session/event', (session, event) => {
    try {
      handleSessionEvent(session, event)
    } catch (error) {
      console.warn('[narration-policy] session/event failed:', error)
    }
  })

  // 强约束模式：直接拒绝（会显示成 Error:，默认不开启）
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    try {
      const config = getConfig()
      if (!config.reminder || config.mode !== 'deny') return decision
      if (decision?.kind !== 'allow') return decision
      const session = sessionOf(exec?.agent)
      if (!sessionEligible(session, config)) return decision
      const counter = counterOf(session)
      const steps = takeReminder(counter, config)
      if (steps === null) return decision
      return { kind: 'deny', reason: nudgeText(steps), info: { name: 'NarrationRequired', code: 'NARRATION_REQUIRED' } }
    } catch (error) {
      console.warn('[narration-policy] pre-execute failed:', error)
      return decision
    }
  })

  // 默认模式：不打断任何工具，只把提醒挂到下一步的 inbox
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const downstream = await next()
    try {
      const config = getConfig()
      if (!config.reminder || config.mode !== 'context') return downstream
      const session = sessionOf(exec?.agent)
      if (!sessionEligible(session, config)) return downstream
      const counter = counterOf(session)
      const steps = takeReminder(counter, config)
      if (steps === null) return downstream
      return { ...downstream, additionalContexts: [noticeMessage(steps), ...(downstream?.additionalContexts ?? [])] }
    } catch (error) {
      console.warn('[narration-policy] post-execute failed:', error)
      return downstream
    }
  })

  // 补充通道：每步请求开始前也检查一次。
  // 「只在思考里想、不调工具」的步没有 post-execute，只有这里能照到。
  // 三个钩子共用 takeReminder，先到先得，不会重复提醒。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const config = getConfig()
      if (!config.reminder || config.mode !== 'context') return decision
      if (decision?.kind !== 'enter') return decision
      const session = sessionOf(payload?.agent)
      if (!sessionEligible(session, config)) return decision
      const counter = counterOf(session)
      // pre-step 比 session/event 更早看到新回合，这里先把回合对账做掉，
      // 免得把上一回合的沉默算到新回合头上。缺失 turn 时不对账。
      applyTurn(counter, payload?.turn)
      const steps = takeReminder(counter, config)
      if (steps === null) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      return { ...decision, messages: [...messages, noticeMessage(steps)] }
    } catch (error) {
      console.warn('[narration-policy] pre-step failed:', error)
      return decision
    }
  })
}
