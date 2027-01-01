// Deterministic test-only provider; no model service, credentials or network.
import {randomUUID} from 'node:crypto'
import {pathToFileURL} from 'node:url'
const {LlmAdapter} = await import(pathToFileURL(process.env.DSH_NARRATION_LLM).href)
export const name = 'narration-host-probe'
export const inject = ['llm','agents','commands','workingDirectory']
const provider = 'narration-fixture'
const ptc = process.env.DSH_NARRATION_PTC === '1'
const scenario = process.env.DSH_NARRATION_CASE
const fixtureClock = ['rolling','long-visible'].includes(scenario)
  ? (await import(pathToFileURL(process.env.DSH_NARRATION_FIXTURE_PLUGIN).href)).setClock
  : null
const ensure = (value, message) => { if (!value) throw Error(message) }

function* text(text) {
  yield {type:'block-start',index:0,blockType:'text'}
  yield {type:'text-delta',index:0,text}
  yield {type:'block-end',index:0,block:{type:'text',text}}
  yield {type:'finish',reason:{kind:'stop'}}
}

function* call(preamble) {
  let index = 0
  if (preamble) {
    yield {type:'block-start',index,blockType:'text'}
    yield {type:'text-delta',index,text:preamble}
    yield {type:'block-end',index,block:{type:'text',text:preamble}}
    index++
  }
  const id = randomUUID()
  const name = ptc ? 'run_code' : 'bash'
  const description = 'Isolated read-only fixture'
  const args = ptc ? {code:'inspect(await tools.bash({command:"printf fixture",description:"Isolated read-only fixture"}));',description} : {command:'printf fixture',description}
  const argumentsJson = JSON.stringify(args)
  yield {type:'block-start',index,blockType:'tool-call'}
  yield {type:'tool-call-delta',index,id,name,argumentsDelta:argumentsJson}
  yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:argumentsJson}}
  yield {type:'finish',reason:{kind:'tool-calls'}}
}

export function apply(ctx) {
  let n = 0
  let notices = 0
  let fakeTime = 1700000000000
  if (fixtureClock) fixtureClock(() => fakeTime)
  class Adapter extends LlmAdapter {
    async *stream(opts) {
      if (opts.purpose) { yield* text('fixture'); return }
      n++
      if (fixtureClock) fakeTime += 30000
      const messages = opts.messages ?? []
      const texts = messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(b=>b.type==='text').map(b=>b.text) : [])
      const policy = texts.some(t => t.includes('按里程碑说人话') && t.includes('有效发现') && t.includes('不是等系统提醒'))
      const nudges = texts.filter(t => t.startsWith('过程汇报提醒：')).length
      console.error('FIXTURE_STEP', n, 'policy='+policy, 'nudges='+nudges)
      ensure(policy,'missing static prompt')
      if (n === 1) {
        const agent = ctx.agents.get(opts.sessionId)
        ensure(agent,'missing real agent handle')
        const status = (await ctx.commands.execute(agent,'/narration-policy status',[],opts.signal))?.result
        ensure(status?.kind === 'success' && status.text.includes(`v${process.env.DSH_NARRATION_EXPECTED_VERSION} 已加载`), 'status command unavailable')
        ensure(status.text.includes(ctx.workingDirectory.get(agent.session)), 'status does not read current directory')
        ensure(status.text.includes(scenario==='disabled'?'动态提醒：关闭':'动态提醒：启用'), 'status eligibility mismatch')
        ensure((opts.tools??[]).some(t=>t.name===(ptc?'run_code':'bash')), 'actual tool unavailable')
        console.error('FIXTURE_STATUS_OK')
      }
      if (scenario === 'disabled') {
        ensure(nudges===0, 'disabled workspace received a reminder')
        if(n<=6){ yield* call(); return }
        ensure(n===7,'unexpected disabled step');yield* text('disabled OK');return
      }
      if (scenario === 'long') {
        const expected = n<=4 ? 0 : n<=8 ? 1 : n<=12 ? 2 : 3
        ensure(nudges===expected, 'unexpected reminder count at step '+n)
        if(n<=16){ yield* call(); return }
        ensure(n===17,'unexpected long step');yield* text('long OK');return
      }
      if (scenario === 'rolling') {
        const expected = [3, 6, 12, 18, 24, 30].filter(step => step < n).length
        ensure(nudges===expected, 'unexpected rolling reminder count at step '+n+': '+nudges+' expected '+expected)
        if(n<=32){ yield* call(); return }
        ensure(n===33,'unexpected rolling step');yield* text('rolling OK');return
      }
      if (scenario === "long-visible") {
        ensure(nudges === (n >= 3 ? 1 : 0), "long visible boundary reminder count at step "+n+": "+nudges)
        if (n >= 3) ensure(texts.some(t=>t.includes("工具批次已经返回")), "missing completed-batch recovery")
        if(n<=3){yield* call("先验证当前工具返回结果。");return}
        ensure(n===4,"unexpected long-visible step");yield* text("long-visible OK");return
      }
      if (scenario === 'proactive') {
        ensure(nudges===0, 'proactive narration should not consume reminder quota')
        const progress = {1:'先检查入口与现有实现。',4:'发现触发路径不同，接下来核对状态。',7:'已定位状态差异，改用通用规则。',10:'定向验证完成，继续回归。'}
        if(n<=12){ yield* call(progress[n]); return }
        ensure(n===13,'unexpected proactive step');yield* text('proactive OK');return
      }
      if (scenario === 'visible') {
        // Three silent steps, a visible progress update, then four silent steps.
        ensure(nudges===(n<9?0:1), 'visible update did not reset silence at '+n)
        if (n<=8) { yield* call(n===4?'进入新的验收阶段。':undefined); return }
        ensure(n===9,'unexpected visible step');yield* text('visible OK');return
      }
      throw Error('unknown fixture case')
    }
  }
  ctx.llm.registerAdapter([provider], new Adapter())
  ctx.on('session/event', (_session,event)=>{
    if (scenario === 'proactive' && event.type === 'assistant/message') {
      const blocks = event.data?.message?.content ?? []
      const textIndex = blocks.findIndex(b => b.type === 'text' && b.text?.trim())
      const toolIndex = blocks.findIndex(b => b.type === 'tool-call')
      if (textIndex >= 0 && toolIndex >= 0) {
        ensure(textIndex < toolIndex, 'visible progress must precede tool execution')
        console.error('FIXTURE_VISIBLE_PROGRESS')
      }
    }
    // Advance virtual time during the second actual tool call, then the
    // next real pre-step must recover the long text-bearing batch.
    if (scenario === "long-visible" && event.type === "tool/call" && n === 2) fakeTime += 120000
    if(event.type==='user/message' && event.data?.source?.kind==='narration-policy') {
      notices++
      ensure(event.data.source.form==='notice','reminder must retain producer source and notice form')
      console.error('FIXTURE_NOTICE',notices)
    }
  })
}
