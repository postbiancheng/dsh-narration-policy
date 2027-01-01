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
 *
 * `mode: "deny"` 为实验性功能：会显示成 Error:，且只应在明确需要强约束时打开。
 * 默认始终使用无侵入的 `context` 模式。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

export const name = 'narration-policy'
export const inject = ['systemPrompt']

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const SECTION_NAME = 'narration-policy'
const SECTION_ORDER = 9000
const MESSAGE_ID_LIMIT = 256
const COMPACTION_ID_LIMIT = 64

export const NARRATION_TEXT = `## 过程汇报（Preamble）

### 按里程碑说人话，主动沟通

你在和用户一起做事，不是静默后台任务。过程叙述是正常工作的组成部分，不是等系统提醒才汇报。

- 开工：需要多个步骤的任务，第一次调工具前先用一句具体的话交代从哪里着手。简单问答直接回答；用户明确只要最终结果时尊重其要求。
- 发现：每当读到影响任务的有效发现、排除一种可能、定位原因或确认关键差异，就主动告诉用户已确认什么、接下来如何推进；即使整个阶段尚未完成也可以说。
- 行动：从排查转入修改、改变方案、开始较长构建或验证时，用一两句说明将做什么以及相关理由。
- 验证：拿到实际结果就同步，比如已通过哪些检查、还有什么未验证。遇到阻塞、失败或需要用户决策时及时说明影响，不把猜测说成成功。
- 长工具：预期耗时的构建、浏览器验收、等待并行任务等，先交代目的与验收点；返回后先说实际结果或阻塞再继续，不把工具本身的状态当作结果。
- 持续执行：即使都是短工具，连续几批或约 1–2 分钟也要找自然节点同步。不等阶段完成；没有新结论就说正在验证的具体问题，不重复搜索日志。
- 用用户可见的 text 正文（不是 reasoning、工具描述或参数），放在下一次工具调用之前，和工具调用写在同一条消息里，随后继续做事，不因汇报而停下来等待用户。
- 自然、具体、简短，不写「现在我来看看」这类空话，不复述工具参数或披露隐藏推理，不编造成果，不重复上次汇报。
- 过程汇报规则不覆盖用户确认、安全规则、明确的任务要求和用户的语言偏好。需要授权时仍先询问。

### 压缩后重新对一遍

- 看到真实的自动 checkpoint 或 compacted-summary 后，依据摘要简短说明已确认的进展和接续动作，再调工具；继续主动报告新发现。`

export const DEFAULTS = {
  // 连续多少步「没有正文、只有思考或工具调用」后提醒一次（一步 = 一条 assistant 消息）
  reasoningSteps: 4,
  // 默认在滚动窗口内最多提醒 3 次；显式旧配置且未指定窗口时仍按每回合上限。
  // 设 0 表示不限制。
  maxPerTurn: 3,
  reminderWindowMs: 300000,
  reminderBackoffMs: 90000,
  maxReminderBackoffMs: 180000,
  // 两次提醒之间至少隔几个回合。新回合若自身达到持续沉默阈值，不会被冷却饿死。
  minTurnsBetweenReminders: 3,
  // 距本轮开始或上次用户可见正文（取较晚者）超过该毫秒数、且至少已有 1 步沉默时，也可触发首次提醒。
  // 滚动 context 模式也检查已返回的带正文工具批次。回合间空闲及权限等待不计入沉默。
  // 0 关闭按时长触发；只在步骤/工具边界检查，不为单个长工具另开定时器。
  maxSilentMs: 90000,
  // 发出提醒后若仍无可见正文，至少再沉默这么多步才允许补提醒。
  repeatAfterSteps: 4,
  // 两次提醒之间的最短间隔，对步数触发和时长触发都全局生效。0 表示关闭该间隔。
  minReminderIntervalMs: 0,
  // 'context' = 不打断工具，只在下一步注入一条提醒（默认，无 Error）
  // 'deny'    = 实验性：拒绝同一工具批次（会显示成 Error:）
  mode: 'context',
  reminder: true,
  // 工作区过滤：路径前缀匹配。拿不到 session 工作区时看 unknownWorkspacePolicy。
  disabledWorkspaces: [],
  enabledWorkspaces: [],
  // enabledWorkspaces 非空且工作区未知时：'allow' 仍启用，'deny' 关闭提醒。
  unknownWorkspacePolicy: 'allow',
}

let clockNow = () => Date.now()

export function setClock(fn) {
  clockNow = typeof fn === 'function' ? fn : () => Date.now()
}

export function resetClock() {
  clockNow = () => Date.now()
}

function nowMs() {
  return clockNow()
}

let configCache = {
  path: '',
  mtime: -1,
  value: { ...DEFAULTS },
  warnedPath: '',
  warnedMtime: null,
}

function configPath() {
  return process.env.DSH_NARRATION_CONFIG ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'narration-policy.json')
}

function parseJsonInteger(value, fallback, min) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) return fallback
  return value
}

function parseEnvInteger(raw, min) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) return undefined
  return n
}

function parseBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function parseEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

function toStringArray(value, fallback = []) {
  if (value === undefined) return fallback
  if (!Array.isArray(value)) return fallback
  return value
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
}

export function normalizeConfig(parsed) {
  const src = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  return {
    reasoningSteps: parseJsonInteger(src.reasoningSteps, DEFAULTS.reasoningSteps, 1),
    maxPerTurn: parseJsonInteger(src.maxPerTurn, DEFAULTS.maxPerTurn, 0),
    // Existing explicit caps keep their old semantics unless the owner opts into a window.
    reminderWindowMs: parseJsonInteger(src.reminderWindowMs,
      Number.isInteger(src.maxPerTurn) && src.maxPerTurn >= 0 ? 0 : DEFAULTS.reminderWindowMs, 0),
    reminderBackoffMs: parseJsonInteger(src.reminderBackoffMs, DEFAULTS.reminderBackoffMs, 0),
    maxReminderBackoffMs: parseJsonInteger(src.maxReminderBackoffMs, DEFAULTS.maxReminderBackoffMs, 0),
    minTurnsBetweenReminders: parseJsonInteger(
      src.minTurnsBetweenReminders,
      DEFAULTS.minTurnsBetweenReminders,
      1,
    ),
    maxSilentMs: parseJsonInteger(src.maxSilentMs, DEFAULTS.maxSilentMs, 0),
    repeatAfterSteps: parseJsonInteger(src.repeatAfterSteps, DEFAULTS.repeatAfterSteps, 1),
    minReminderIntervalMs: parseJsonInteger(
      src.minReminderIntervalMs,
      DEFAULTS.minReminderIntervalMs,
      0,
    ),
    mode: parseEnum(src.mode, ['context', 'deny'], DEFAULTS.mode),
    reminder: parseBoolean(src.reminder, DEFAULTS.reminder),
    disabledWorkspaces: toStringArray(src.disabledWorkspaces, DEFAULTS.disabledWorkspaces),
    enabledWorkspaces: toStringArray(src.enabledWorkspaces, DEFAULTS.enabledWorkspaces),
    unknownWorkspacePolicy: parseEnum(
      src.unknownWorkspacePolicy,
      ['allow', 'deny'],
      DEFAULTS.unknownWorkspacePolicy,
    ),
  }
}

function applyEnvOverrides(value) {
  const next = { ...value }
  const envSteps = parseEnvInteger(process.env.DSH_NARRATION_REASONING_STEPS, 1)
  if (envSteps !== undefined) next.reasoningSteps = envSteps
  if (process.env.DSH_NARRATION_REMINDER === '0') next.reminder = false
  return next
}

export function resetConfigCache() {
  configCache = {
    path: '',
    mtime: -1,
    value: { ...DEFAULTS },
    warnedPath: '',
    warnedMtime: null,
  }
}

function warnInvalidConfig(path, mtime, error) {
  if (configCache.warnedPath === path && configCache.warnedMtime === mtime) return
  configCache.warnedPath = path
  configCache.warnedMtime = mtime
  console.warn('[narration-policy] invalid config, keeping last valid config:', path, error)
}

export function getConfig() {
  const path = configPath()
  let mtime
  try {
    mtime = statSync(path).mtimeMs
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      configCache = {
        path,
        mtime: -1,
        value: { ...DEFAULTS },
        warnedPath: '',
        warnedMtime: null,
      }
      return applyEnvOverrides({ ...configCache.value })
    }
    warnInvalidConfig(path, configCache.mtime, error?.message ?? error)
    return applyEnvOverrides({ ...configCache.value })
  }

  if (path !== configCache.path || mtime !== configCache.mtime) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('config root must be an object')
      }
      configCache = {
        path,
        mtime,
        value: normalizeConfig(parsed),
        warnedPath: '',
        warnedMtime: null,
      }
    } catch (error) {
      warnInvalidConfig(path, mtime, error?.message ?? error)
      configCache = {
        ...configCache,
        path,
        mtime,
      }
    }
  }
  return applyEnvOverrides({ ...configCache.value })
}

/* ---------- 统一会话状态机 ---------- */

const sessions = new WeakMap()

function createSessionState() {
  return {
    silentSteps: 0,
    turn: undefined,
    reminders: 0,
    reminderTimes: [],
    unansweredReminders: 0,
    turnIndex: 0,
    lastReminderTurnIndex: null,
    lastVisibleTextAt: nowMs(),
    turnStartedAt: nowMs(),
    lastReminderAt: null,
    silentStepsAtLastReminder: 0,
    awaitingFollowUp: false,
    lastAssistantMessageId: null,
    visibleToolIds: new Set(),
    visibleToolCompleted: false,
    visibleToolElapsedMs: 0,
    pendingApprovals: new Set(),
    approvalWaitSince: null,
    approvalWaitMs: 0,
    turnEnded: false,
    denyBatchKey: null,
    denyBatchSteps: 0,
    seenMessageIds: new Set(),
    messageIdOrder: [],
    seenCompactionIds: new Set(),
    compactionIdOrder: [],
    activeCompactionKey: null,
    compactionInProgress: false,
    compactionSeq: 0,
  }
}

export function counterOf(session) {
  let counter = sessions.get(session)
  if (counter === undefined) {
    counter = createSessionState()
    sessions.set(session, counter)
  }
  return counter
}

export function inspectCounter(session) {
  const counter = counterOf(session)
  return {
    silentSteps: counter.silentSteps,
    turn: counter.turn,
    reminders: counter.reminders,
    reminderTimes: [...counter.reminderTimes],
    unansweredReminders: counter.unansweredReminders,
    turnIndex: counter.turnIndex,
    lastReminderTurnIndex: counter.lastReminderTurnIndex,
    lastVisibleTextAt: counter.lastVisibleTextAt,
    turnStartedAt: counter.turnStartedAt,
    lastReminderAt: counter.lastReminderAt,
    silentStepsAtLastReminder: counter.silentStepsAtLastReminder,
    awaitingFollowUp: counter.awaitingFollowUp,
    lastAssistantMessageId: counter.lastAssistantMessageId,
    visibleToolCompleted: counter.visibleToolCompleted,
    visibleToolElapsedMs: counter.visibleToolElapsedMs,
    approvalWaitMs: counter.approvalWaitMs,
    waitingForApproval: counter.pendingApprovals.size > 0,
    denyBatchKey: counter.denyBatchKey,
    denyBatchSteps: counter.denyBatchSteps,
  }
}

function rememberBounded(set, order, id, limit) {
  if (set.has(id)) return false
  set.add(id)
  order.push(id)
  if (order.length > limit) {
    const expired = order.shift()
    set.delete(expired)
  }
  return true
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

export function workspacePathOf(session, workingDirectory) {
  if (session == null || typeof session !== 'object') return undefined
  // DSH 0.4 workspace identity is separate from its effective directory.
  // header.cwd is the original project and can be stale after a worktree move.
  try {
    if (workingDirectory) {
      const host = workingDirectory.host?.(session)
      const actual = firstNonEmptyString(host?.cwd, workingDirectory.get?.(session))
      if (actual) return actual
    }
  } catch {
    // Legacy/custom profiles may not expose the projected working directory.
  }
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

export function isWorkspaceEnabled(session, config = getConfig(), workingDirectory) {
  const workspace = workspacePathOf(session, workingDirectory)
  const disabled = Array.isArray(config?.disabledWorkspaces) ? config.disabledWorkspaces : []
  const enabled = Array.isArray(config?.enabledWorkspaces) ? config.enabledWorkspaces : []
  if (workspace === undefined) {
    if (enabled.length === 0) return true
    return config?.unknownWorkspacePolicy !== 'deny'
  }
  if (disabled.some((prefix) => pathMatchesPrefix(workspace, prefix))) return false
  if (enabled.length === 0) return true
  return enabled.some((prefix) => pathMatchesPrefix(workspace, prefix))
}

function silenceBaselineAt(counter, now) {
  const visibleAt = typeof counter.lastVisibleTextAt === 'number' ? counter.lastVisibleTextAt : now
  const turnAt = typeof counter.turnStartedAt === 'number' ? counter.turnStartedAt : now
  return Math.max(visibleAt, turnAt)
}

function elapsedSinceVisible(counter, now) {
  const waiting = counter.approvalWaitSince == null ? 0 : Math.max(0, now - counter.approvalWaitSince)
  return Math.max(0, now - silenceBaselineAt(counter, now) - (counter.approvalWaitMs ?? 0) - waiting)
}

// A text-bearing tool batch can consume minutes after its preamble. Check
// only when its identified results have arrived, never while it is running.
function visibleLongBoundary(counter, config) {
  return rollingMode(config) && counter.silentSteps === 0 && counter.visibleToolCompleted
    && !counter.awaitingFollowUp && config.maxSilentMs > 0
    && counter.visibleToolElapsedMs >= config.maxSilentMs
}

export function isSilenceThresholdMet(counter, config, now = nowMs()) {
  if (counter.turnEnded || counter.pendingApprovals?.size) return false
  if (visibleLongBoundary(counter, config)) return true
  if (counter.silentSteps < 1) return false
  if (counter.silentSteps >= config.reasoningSteps) return true
  return config.maxSilentMs > 0 && elapsedSinceVisible(counter, now) >= config.maxSilentMs
}

function cooldownBypassSteps(config) {
  return config.reasoningSteps + Math.max(config.repeatAfterSteps, 1)
}

// 跨回合冷却仍会挡住「刚过线」的短沉默；新回合若自身持续沉默到更高阈值，允许提醒。
export function turnsGateOpen(counter, config, now = nowMs()) {
  if (counter.lastReminderTurnIndex === null) return true
  if (counter.turnIndex === counter.lastReminderTurnIndex) return true
  if (counter.turnIndex - counter.lastReminderTurnIndex >= config.minTurnsBetweenReminders) return true
  if (counter.silentSteps >= cooldownBypassSteps(config)) return true
  return (counter.silentSteps >= 1 || visibleLongBoundary(counter, config))
    && config.maxSilentMs > 0
    && elapsedSinceVisible(counter, now) >= config.maxSilentMs
}

export function isTopLevel(session) {
  const meta = session?.meta
  if (meta === undefined) return true
  if (meta.origin === 'subagent') return false
  if (typeof meta.delegationDepth === 'number' && meta.delegationDepth > 0) return false
  return true
}

export function sessionEligible(session, config = getConfig(), workingDirectory) {
  if (session == null || typeof session !== 'object') return false
  if (!isTopLevel(session) || !isWorkspaceEnabled(session, config, workingDirectory)) {
    // Never carry a partially counted silent streak out of a disabled workspace.
    sessions.delete(session)
    return false
  }
  return true
}

function rollingMode(config) {
  // Never turn experimental deny mode into a recurring tool denial.
  return config.mode === 'context' && config.reminderWindowMs > 0
}

function recentReminders(counter, config, now) {
  if (!rollingMode(config) || config.maxPerTurn === 0) {
    counter.reminderTimes = []
    return 0
  }
  // Retain only timestamps relevant to this window. A backward clock adjustment
  // must not release the budget early.
  counter.reminderTimes = (counter.reminderTimes ?? []).filter(at => now - at < config.reminderWindowMs)
  return counter.reminderTimes.length
}

function followUpReady(counter, config, now) {
  if (!counter.awaitingFollowUp) return true
  const stepsSince = counter.silentSteps - counter.silentStepsAtLastReminder
  if (stepsSince >= config.repeatAfterSteps) return true
  // A new silent step can take minutes to finish. At a *new* step boundary,
  // allow a time-based follow-up without repeating within the same tool batch.
  return rollingMode(config) && stepsSince > 0 && config.maxSilentMs > 0
    && now - counter.lastReminderAt >= config.maxSilentMs
}

function reminderIntervalOpen(counter, config, now) {
  if (counter.lastReminderAt == null) return true
  const base = rollingMode(config) ? config.reminderBackoffMs : 0
  const ceiling = rollingMode(config) ? Math.max(base, config.maxReminderBackoffMs) : 0
  const exponent = Math.max(0, Math.min(30, (counter.unansweredReminders ?? 0) - 1))
  const backoff = Math.min(ceiling, base * 2 ** exponent)
  return now - counter.lastReminderAt >= Math.max(config.minReminderIntervalMs, backoff)
}

// 共享判断：够不够格提醒。够格就记下「已发送提醒」，但不把沉默步数清零。
// 发送提醒 ≠ 模型已经完成可见汇报。三个钩子共用这一处，先到先得。
export function takeReminder(counter, config, now = nowMs()) {
  if (!isSilenceThresholdMet(counter, config, now)) return null
  const rolling = rollingMode(config)
  const used = rolling ? recentReminders(counter, config, now) : counter.reminders
  if (config.maxPerTurn > 0 && used >= config.maxPerTurn) return null
  if (!reminderIntervalOpen(counter, config, now)) return null
  if (!followUpReady(counter, config, now)) return null
  if (!turnsGateOpen(counter, config, now)) return null
  const steps = counter.silentSteps
  counter.reminders += 1
  if (rolling && config.maxPerTurn > 0) counter.reminderTimes.push(now)
  counter.unansweredReminders = Math.min(32, (counter.unansweredReminders ?? 0) + 1)
  counter.lastReminderTurnIndex = counter.turnIndex
  counter.lastReminderAt = now
  counter.silentStepsAtLastReminder = counter.silentSteps
  counter.awaitingFollowUp = true
  return steps
}

export function currentBatchKey(counter) {
  if (counter.lastAssistantMessageId) {
    return `msg:${counter.lastAssistantMessageId}:${counter.turnIndex}`
  }
  return `step:${counter.turnIndex}:${counter.silentSteps}`
}

export function markDenyBatch(counter, steps) {
  counter.denyBatchKey = currentBatchKey(counter)
  counter.denyBatchSteps = steps
}

export function denyBatchActive(counter) {
  return counter.denyBatchKey != null && counter.denyBatchKey === currentBatchKey(counter)
}

function clearDenyBatch(counter) {
  counter.denyBatchKey = null
  counter.denyBatchSteps = 0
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

export function applyTurn(counter, turn, now = nowMs()) {
  if (turn === undefined) return false
  if (turn !== counter.turn) {
    counter.turn = turn
    counter.turnIndex += 1
    counter.silentSteps = 0
    counter.reminders = 0
    counter.unansweredReminders = 0
    counter.awaitingFollowUp = false
    counter.silentStepsAtLastReminder = 0
    counter.lastAssistantMessageId = null
    counter.visibleToolIds.clear()
    counter.visibleToolCompleted = false
    counter.visibleToolElapsedMs = 0
    counter.pendingApprovals.clear()
    counter.approvalWaitSince = null
    counter.approvalWaitMs = 0
    counter.turnEnded = false
    counter.turnStartedAt = now
    clearDenyBatch(counter)
    return true
  }
  return false
}

export function recordAssistantStep(counter, blocks, now = nowMs()) {
  counter.visibleToolIds.clear()
  counter.visibleToolCompleted = false
  counter.visibleToolElapsedMs = 0
  if (hasText(blocks)) {
    // Only host-issued call IDs are tracked; neither arguments nor results
    // are inspected or retained. Unknown IDs safely fall back to the old rule.
    const calls = blocks.filter(block => block?.type === "tool-call")
    if (calls.every(block => typeof block.id === "string" && block.id)
      && new Set(calls.map(block => block.id)).size === calls.length) {
      for (const block of calls) counter.visibleToolIds.add(block.id)
    }
    counter.approvalWaitMs = 0
    counter.approvalWaitSince = counter.pendingApprovals.size ? now : null
    counter.silentSteps = 0
    counter.lastVisibleTextAt = now
    counter.unansweredReminders = 0
    counter.awaitingFollowUp = false
    counter.silentStepsAtLastReminder = 0
    return
  }
  if (isSilentStep(blocks)) counter.silentSteps += 1
}

export function resetReminderCooldown(counter) {
  counter.lastReminderTurnIndex = null
  counter.reminders = 0
  counter.awaitingFollowUp = false
}

function eventRole(event) {
  return event?.data?.message?.role ?? event?.data?.role ?? event?.role
}

function eventSourceKind(event) {
  return event?.data?.message?.source?.kind
    ?? event?.data?.source?.kind
    ?? event?.source?.kind
}

export function isUserOriginEvent(event) {
  if (event?.type === 'user/message') return true
  if (eventRole(event) === 'user') return true
  if (eventSourceKind(event) === 'user') return true
  return false
}

function compactionTypeOf(event) {
  return typeof event?.type === 'string' ? event.type : ''
}

export function isCompactionStart(event) {
  const type = compactionTypeOf(event)
  return type === 'compaction/start' || type === 'compaction/begin'
}

export function isCompactionCompletion(event) {
  try {
    if (isUserOriginEvent(event)) return false
    const type = compactionTypeOf(event)
    if (type === 'system/message') return false
    if (type === 'compaction/end') return !event?.data?.error
    if (type === 'compaction/summary' || type === 'compaction/prune' || type === 'compaction/complete') {
      return true
    }
    if (type.startsWith('compaction/')) {
      if (/(start|begin|progress|update)/.test(type)) return false
      return /(end|complete|completed|summary|done|success|prune)/.test(type)
    }
    return false
  } catch {
    return false
  }
}

// 仅把宿主明确的压缩完成事件视为重置信号。普通用户正文、start / 进行中事件都不算。
export function isCompactionSignal(event) {
  return isCompactionCompletion(event)
}

function explicitCompactionId(event) {
  return firstNonEmptyString(
    event?.data?.compactionId,
    event?.data?.id,
    event?.id,
  )
}

function compactionKeyOf(event, counter) {
  if (counter.compactionInProgress && counter.activeCompactionKey) {
    return counter.activeCompactionKey
  }
  const explicit = explicitCompactionId(event)
  if (explicit) return `id:${explicit}`
  if (event?.data?.turn !== undefined && event?.data?.turn !== null) {
    return `turn:${event.data.turn}`
  }
  if (counter.activeCompactionKey) return counter.activeCompactionKey
  if (counter.turn !== undefined) return `turn:${counter.turn}`
  return `seq:${counter.compactionSeq || 1}`
}

function noteCompactionStart(counter, event) {
  const explicit = explicitCompactionId(event)
  if (explicit) {
    counter.activeCompactionKey = `id:${explicit}`
  } else if (event?.data?.turn !== undefined && event?.data?.turn !== null) {
    counter.activeCompactionKey = `turn:${event.data.turn}`
  } else {
    counter.compactionSeq += 1
    counter.activeCompactionKey = `seq:${counter.compactionSeq}`
  }
  counter.compactionInProgress = true
}

function resetOnCompaction(counter, event, config) {
  const key = compactionKeyOf(event, counter)
  const type = compactionTypeOf(event)
  if (type === 'compaction/end' || type === 'compaction/complete') {
    counter.compactionInProgress = false
  }
  if (!rememberBounded(counter.seenCompactionIds, counter.compactionIdOrder, key, COMPACTION_ID_LIMIT)) {
    return false
  }
  if (rollingMode(config)) {
    // Compaction can reopen the legacy turn gate but must not refill the
    // time budget or pretend an unanswered reminder received visible text.
    counter.lastReminderTurnIndex = null
  } else {
    resetReminderCooldown(counter)
  }
  counter.activeCompactionKey = key
  return true
}

function messageIdOf(event) {
  const message = event?.data?.message
  return firstNonEmptyString(
    message?.id,
    event?.data?.messageId,
    event?.data?.id,
    event?.id,
  )
}

export function handleSessionEvent(session, event, config = getConfig(), workingDirectory) {
  if (!sessionEligible(session, config, workingDirectory)) return
  const counter = counterOf(session)
  if (event?.type === 'turn/start') {
    applyTurn(counter, event.data?.turn)
    return
  }

  if (event?.type === "turn/end") {
    if (event.data?.turn === undefined || event.data.turn === counter.turn) {
      counter.turnEnded = true
      counter.visibleToolIds.clear()
      counter.visibleToolCompleted = false
      counter.visibleToolElapsedMs = 0
      counter.pendingApprovals.clear()
      counter.approvalWaitSince = null
    }
    return
  }
  if (counter.turnEnded && event?.type === "assistant/message" && event.data?.turn !== undefined
    && event.data.turn !== counter.turn
    && !(typeof event.data.turn === "number" && typeof counter.turn === "number" && event.data.turn < counter.turn)) {
    applyTurn(counter, event.data.turn)
  }
  if (counter.turnEnded && !isCompactionStart(event) && !isCompactionCompletion(event)) return
  // Approval waits are not active collaboration time. Multiple concurrent
  // requests share a single pause interval; duplicates cannot extend it.
  if (event?.type === "approval/asked") {
    const id = event.data?.id
    if (typeof id === "string" && id) {
      if (!counter.pendingApprovals.size) counter.approvalWaitSince = nowMs()
      counter.pendingApprovals.add(id)
    }
    return
  }
  if (event?.type === "approval/decided") {
    if (counter.pendingApprovals.delete(event.data?.id) && !counter.pendingApprovals.size) {
      counter.approvalWaitMs += Math.max(0, nowMs() - (counter.approvalWaitSince ?? nowMs()))
      counter.approvalWaitSince = null
    }
    return
  }
  if (event?.type === "tool/result") {
    if (event.data?.turn !== undefined && event.data.turn !== counter.turn) return
    const id = event.data?.message?.toolCallId
    if (counter.visibleToolIds.delete(id) && !counter.visibleToolIds.size) {
      counter.visibleToolCompleted = true
      counter.visibleToolElapsedMs = elapsedSinceVisible(counter, nowMs())
    }
    return
  }

  if (isCompactionStart(event) && !isUserOriginEvent(event)) {
    noteCompactionStart(counter, event)
  } else if (isCompactionCompletion(event)) {
    resetOnCompaction(counter, event, config)
  }

  if (event?.type !== 'assistant/message') return
  const messageId = messageIdOf(event)
  if (messageId && !rememberBounded(
    counter.seenMessageIds,
    counter.messageIdOrder,
    messageId,
    MESSAGE_ID_LIMIT,
  )) {
    return
  }

  const blocks = blocksOf(event.data?.message)
  if (blocks.length === 0) return
  applyTurn(counter, event.data?.turn)
  clearDenyBatch(counter)
  if (messageId) counter.lastAssistantMessageId = messageId
  recordAssistantStep(counter, blocks)
}

/* ---------- 提醒消息 ---------- */

export function nudgeText(steps, unanswered = 1) {
  const lead = steps === 0
    ? "过程汇报提醒：刚才有正文的工具批次已经返回，距上次汇报已过较长时间。"
    : `过程汇报提醒：你已连续 ${steps} 步没有留下文字。`
  const recovery = unanswered > 1
    ? "此前已有提醒但仍未见正文。下一条助手消息先写可见 text，再调工具；不要把 reasoning、工具描述或参数当成汇报。"
    : "请先用一两句用户可见文字说清已确认的发现或实际进展，以及接下来如何推进；"
  return lead + recovery
    + "例如说明：验证确认了什么、剩余哪个具体问题，或结果尚待确认；不编造成果、不重复上次汇报。"
    + "把文字放在下一次工具调用之前，并继续执行；后续遇到新的有效发现、行动转换、验证结果或阻塞时主动沟通，无需等待提醒。"
    + "用户明确只要最终结果时不要额外输出。这不改变用户确认、安全规则、任务要求或语言偏好。"
}

export function noticeMessage(steps, unanswered = 1) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: nudgeText(steps, unanswered) }],
    source: Object.freeze({ kind: SECTION_NAME, form: "notice", summary: "过程汇报提醒" }),
  }
}

function denyDecision(steps) {
  return { kind: 'deny', reason: nudgeText(steps), info: { name: 'NarrationRequired', code: 'NARRATION_REQUIRED' } }
}

export function apply(ctx) {
  // Optional lookup preserves minimal/custom profiles without these services.
  const service = (name) => ctx.get?.(name) ?? ctx[name]
  const workingDirectory = () => service('workingDirectory')
  const eligible = (session, config) => sessionEligible(session, config, workingDirectory())
  const commandRegistry = service('commands')
  if (typeof commandRegistry?.register === 'function') {
    commandRegistry.register({
      name: 'narration-policy',
      definitionId: 'dsh-narration-policy/status',
      description: '查看过程汇报插件的加载状态、配置及当前会话计数',
      input: { hint: '[status]' },
      handler: ({ agent, rawInput = '' }) => {
        if (rawInput.trim() && rawInput.trim() !== 'status') {
          return { kind: 'error', text: '用法：/narration-policy status' }
        }
        const config = getConfig()
        const session = sessionOf(agent)
        const active = config.reminder && eligible(session, config)
        const state = session && typeof session === 'object' ? inspectCounter(session) : null
        const rolling = rollingMode(config)
        const recent = state?.reminderTimes.filter(at => nowMs() - at < config.reminderWindowMs).length ?? 0
        return {
          kind: 'success',
          text: [
            `narration-policy v${PACKAGE_VERSION} 已加载；静态里程碑汇报规则已注册。`,
            `当前会话动态提醒：${active ? '启用' : '关闭'}；模式：${config.mode}`,
            `当前工作目录：${workspacePathOf(session, workingDirectory()) ?? '未知'}`,
            `阈值：${config.reasoningSteps} 步 / ${config.maxSilentMs} ms；${rolling ? `滚动 ${config.reminderWindowMs / 1000} 秒上限：${config.maxPerTurn || '不限'}（已用 ${recent}）` : `每轮上限：${config.maxPerTurn || '不限'}`}`,
            `本轮：连续沉默 ${state?.silentSteps ?? 0} 步，已提醒 ${state?.reminders ?? 0} 次。`,
          ].join('\n'),
        }
      },
    })
  }
  ctx.effect(
    () => ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: NARRATION_TEXT }),
    'narration-policy.section()',
  )

  ctx.on('session/event', (session, event) => {
    try {
      handleSessionEvent(session, event, getConfig(), workingDirectory())
    } catch (error) {
      console.warn('[narration-policy] session/event failed:', error)
    }
  })

  // 实验性 deny：同一 assistant 步 / 工具批次内，一旦触发提醒，后续同批工具一并拒绝。
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    try {
      const config = getConfig()
      if (!config.reminder || config.mode !== 'deny' || exec?.signal?.aborted) return decision
      if (decision?.kind !== 'allow') return decision
      const session = sessionOf(exec?.agent)
      if (!eligible(session, config)) return decision
      const counter = counterOf(session)
      if (denyBatchActive(counter)) return denyDecision(counter.denyBatchSteps)
      const steps = takeReminder(counter, config)
      if (steps === null) return decision
      markDenyBatch(counter, steps)
      return denyDecision(steps)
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
      if (!config.reminder || config.mode !== 'context' || exec?.signal?.aborted) return downstream
      const session = sessionOf(exec?.agent)
      if (!eligible(session, config)) return downstream
      const counter = counterOf(session)
      const steps = takeReminder(counter, config)
      if (steps === null) return downstream
      return { ...downstream, additionalContexts: [noticeMessage(steps, counter.unansweredReminders), ...(downstream?.additionalContexts ?? [])] }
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
      if (!config.reminder || config.mode !== 'context' || payload?.signal?.aborted) return decision
      if (decision?.kind !== 'enter') return decision
      const session = sessionOf(payload?.agent)
      if (!eligible(session, config)) return decision
      const counter = counterOf(session)
      // pre-step 比 session/event 更早看到新回合，这里先把回合对账做掉，
      // 免得把上一回合的沉默算到新回合头上。缺失 turn 时不对账。
      applyTurn(counter, payload?.turn)
      const steps = takeReminder(counter, config)
      if (steps === null) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      return { ...decision, messages: [...messages, noticeMessage(steps, counter.unansweredReminders)] }
    } catch (error) {
      console.warn('[narration-policy] pre-step failed:', error)
      return decision
    }
  })
}
