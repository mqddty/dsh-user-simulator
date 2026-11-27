import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { buildTool, inject, name as pluginName } from '../lib/index.js'

/** Ten user messages that give the style analyzer real material. */
const USER_TEXTS = [
  '这个我觉得可以先跑一下看看结果，不行再改。',
  '别急着定方案，先把数据拉出来对一遍？',
  '好的，我下午处理',
  '这里为什么会报错？',
  '这个我觉得参数有点问题，先跑一下再定。',
  '麻烦把日志贴一下，谢谢',
  '先把最小可用的版本跑通再说',
  '这个我下午看一下，晚点回你',
  '别急着删，先备份一份',
  '行，那就按这个来',
]

/** One real client turn. */
function eventOf(text) {
  return {
    type: 'user/message',
    seq: 1,
    time: 1,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-x' } },
  }
}

const USER_EVENTS = USER_TEXTS.map(eventOf)
/** Below the solo-evidence floor, so other sessions get read. */
const THIN_EVENTS = USER_EVENTS.slice(0, 2)

const MODEL_REPLY = JSON.stringify({
  candidates: [
    { text: '先跑一遍看看，不行再改', rationale: '短句、爱说先试试' },
    { text: '我觉得可以先跑一下，别急着定', rationale: '常用措辞' },
  ],
  confidence: 'high',
})

/** A fake llm that records calls and replays one canned reply. */
function fakeLlm(reply = MODEL_REPLY, { fail = false, withoutPrepareCall = false } = {}) {
  const calls = []
  const streamOf = () =>
    (async function* generate() {
      if (fail) throw new Error('provider refused')
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  if (withoutPrepareCall) return { calls, stream(options) { calls.push(options); return streamOf() } }
  return {
    calls,
    async prepareCall(config) {
      calls.push(config)
      return { config, stream: () => streamOf() }
    },
  }
}

/** Build the generation tool over fakes. */
function tool(overrides = {}) {
  return buildTool({
    llm: fakeLlm(),
    readEvents: async () => USER_EVENTS,
    listRecords: async () => [],
    resolveSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
    options: { candidates: 2, maxChars: 300 },
    ...overrides,
  })
}

function runContext({ aborted = false, agent = { id: 'session-1' } } = {}) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  return { agent, signal: controller.signal }
}

/** An older, delegated-looking session in another language. */
const OLDER_SESSION = Array.from({ length: 400 }, (_, index) =>
  eventOf(`english message number ${index} ${'and more words about shipping the build to production '.repeat(3)}`),
)

test('the plugin advertises its identity', () => {
  assert.equal(pluginName, 'dsh-user-simulator')
  assert.deepEqual(inject, ['tools', 'llm'])
})

test('the tool exposes exactly the drafting parameters', () => {
  const definition = tool()
  assert.equal(definition.name, 'simulate_user_reply')
  assert.deepEqual(Object.keys(definition.parameters.properties).sort(), [
    'candidates',
    'context',
    'max_chars',
    'question',
    'samples',
    'use_history',
  ])
  assert.deepEqual(definition.parameters.required, ['question'])
})

test('no part of the tool can send or publish anything', () => {
  const serialized = JSON.stringify(tool()).toLowerCase()
  for (const verb of ['send', 'submit', 'publish', 'deliver', 'dispatch']) {
    assert.ok(!serialized.includes(verb), `the tool surface mentions "${verb}"`)
  }
})

test('the description only claims to run on an explicit request', () => {
  assert.match(tool().description, /明确要求|主动要求/)
})

test('the runtime sources cannot transmit anything', async () => {
  const forbidden = ['node:fs', 'node:http', 'node:https', 'node:net', 'child_process', 'fetch(', 'XMLHttpRequest', 'WebSocket']
  for (const file of ['index.js', 'style.js', 'prompt.js', 'parse.js', 'history.js']) {
    const text = await readFile(new URL(`../lib/${file}`, import.meta.url), 'utf8')
    for (const token of forbidden) assert.ok(!text.includes(token), `lib/${file} references ${token}`)
  }
})

test('a call without an owning agent is refused', async () => {
  await assert.rejects(() => tool().execute({ question: '在吗' }, runContext({ agent: null })), /session|agent/i)
})

test('an already cancelled call returns a cancelled result', async () => {
  const llm = fakeLlm()
  const result = await tool({ llm }).execute({ question: '在吗' }, runContext({ aborted: true }))
  assert.equal(result.cancelled, true)
  assert.deepEqual(result.candidates, [])
  assert.equal(llm.calls.length, 0)
})

test('with no evidence at all the tool refuses to invent a style', async () => {
  const llm = fakeLlm()
  const result = await tool({ llm, readEvents: async () => [] }).execute({ question: '在吗' }, runContext())
  assert.equal(result.insufficient, true)
  assert.deepEqual(result.candidates, [])
  assert.equal(llm.calls.length, 0)
  assert.ok(typeof result.disclaimer === 'string' && result.disclaimer.length > 10)
})

test('a normal call returns candidates grounded in the session history', async () => {
  const llm = fakeLlm()
  const result = await tool({ llm }).execute({ question: '这个方案能下周上线吗', context: '刚聊完排期' }, runContext())
  assert.equal(result.simulated, true)
  assert.equal(result.candidates.length, 2)
  assert.ok(result.disclaimer.length > 10)
  assert.equal(result.evidence.messages, USER_TEXTS.length)
  assert.equal(result.evidence.sessions, 1)
  assert.equal(result.model.provider, 'deepseek-account')
  assert.equal(llm.calls.length, 1)
})

test('the model sees the user own words as few-shot material', async () => {
  let seen = ''
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push(config)
      return {
        config,
        stream(request) {
          seen = JSON.stringify(request.messages) + String(request.system ?? '')
          return (async function* generate() {
            yield { type: 'text-delta', index: 0, text: MODEL_REPLY }
          })()
        },
      }
    },
  }
  await tool({ llm }).execute({ question: '这个方案能下周上线吗' }, runContext())
  assert.ok(seen.includes('先跑一下'), 'a representative user sample never reached the model')
})

test('samples style the draft but do not count as session evidence', async () => {
  const samples = Array.from({ length: 8 }, (_, index) => `样本第${index}句，先跑一下`)
  const result = await tool({ readEvents: async () => [] }).execute({ question: '在吗', samples, candidates: 3 }, runContext())
  assert.equal(result.insufficient, undefined)
  assert.equal(result.candidates.length, 1, 'samples lifted the evidence floor')
  assert.equal(result.evidence.messages, 0)
  assert.equal(result.evidence.samples, 8)
  assert.match(String(result.note ?? ''), /把握有限|证据不足|只有/)
})

test('thin evidence asks for one candidate', async () => {
  const result = await tool({ readEvents: async () => THIN_EVENTS }).execute({ question: '在吗', candidates: 3 }, runContext())
  assert.equal(result.candidates.length, 1)
})

test('a malformed model reply is labelled in the rationale', async () => {
  const result = await tool({ llm: fakeLlm('行吧，那就先这样。') }).execute({ question: '在吗' }, runContext())
  assert.equal(result.candidates.length, 1)
  assert.match(result.candidates[0].rationale, /结构化解析失败/)
  assert.match(tool().output.render({}, result)[0].text, /结构化解析失败/)
})

test('an empty model reply is an actionable error', async () => {
  await assert.rejects(() => tool({ llm: fakeLlm('') }).execute({ question: '在吗' }, runContext()), /空回复|empty/i)
})

test('a provider failure surfaces an actionable error', async () => {
  await assert.rejects(
    () => tool({ llm: fakeLlm(MODEL_REPLY, { fail: true }) }).execute({ question: '在吗' }, runContext()),
    /模型|model|deepseek-account/i,
  )
})

test('a runtime without prepareCall still works', async () => {
  const llm = fakeLlm(MODEL_REPLY, { withoutPrepareCall: true })
  const result = await tool({ llm }).execute({ question: '在吗' }, runContext())
  assert.equal(result.candidates.length, 2)
  assert.equal(llm.calls.length, 1)
})

test('the reply language follows the current conversation', async () => {
  let system = ''
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push(config)
      return {
        config,
        stream(request) {
          system = String(request.system ?? '')
          return (async function* generate() {
            yield { type: 'text-delta', index: 0, text: MODEL_REPLY }
          })()
        },
      }
    },
  }
  await tool({
    llm,
    readEvents: async id => (id === 'session-1' ? THIN_EVENTS : OLDER_SESSION),
    listRecords: async () => [
      { header: { id: 'session-1', createdAt: 2 } },
      { header: { id: 'session-2', createdAt: 1 } },
    ],
  }).execute({ question: '这个能发吗' }, runContext())
  assert.ok(system.includes('对话模拟'), 'the older English session flipped the reply language')
})

test('one huge older session cannot crowd out the budget, and says so', async () => {
  const result = await tool({
    readEvents: async id => (id === 'session-1' ? THIN_EVENTS : OLDER_SESSION),
    listRecords: async () => [
      { header: { id: 'session-1', createdAt: 2 } },
      { header: { id: 'session-2', createdAt: 1 } },
    ],
    options: { candidates: 2, maxChars: 300, maxCharsPerSession: 500 },
  }).execute({ question: '这个能发吗' }, runContext())
  assert.match(String(result.evidence.degraded ?? ''), /单会话上限/)
  assert.match(String(result.note ?? ''), /单会话上限/)
})

test('delegated sessions are skipped and counted', async () => {
  const result = await tool({
    readEvents: async id => (id === 'session-1' ? THIN_EVENTS : USER_EVENTS),
    listRecords: async () => [
      { header: { id: 'session-1', createdAt: 2 } },
      { header: { id: 'session-2', createdAt: 1, origin: 'subagent', delegationDepth: 1 } },
    ],
  }).execute({ question: '在吗' }, runContext())
  assert.equal(result.evidence.sessions, 1)
  assert.match(String(result.evidence.degraded ?? ''), /委派|子智能体/)
})

test('a delegated current session does not count its own task prompt', async () => {
  const result = await tool({
    readEvents: async id => (id === 'session-1' ? [eventOf('You verify one dimension for this delivery')] : USER_EVENTS),
    listRecords: async () => [
      { header: { id: 'session-1', createdAt: 2, origin: 'subagent', delegationDepth: 1 } },
      { header: { id: 'session-2', createdAt: 1 } },
    ],
  }).execute({ question: '在吗' }, runContext())
  assert.equal(result.evidence.messages, USER_TEXTS.length)
  assert.match(String(result.evidence.degraded ?? ''), /子智能体|委派/)
})

test('an unmarked turn beside a marked one is excluded and counted', async () => {
  const events = [
    USER_EVENTS[0],
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'unmarked prompt' }], source: { kind: 'user' } } },
  ]
  const result = await tool({ readEvents: async () => events }).execute({ question: '在吗' }, runContext())
  assert.equal(result.evidence.messages, 1)
  assert.match(String(result.evidence.degraded ?? ''), /客户端标记/)
})

test('an unreadable older session is reported', async () => {
  const result = await tool({
    readEvents: async id => {
      if (id === 'session-1') return THIN_EVENTS
      throw new Error('session-9 is locked')
    },
    listRecords: async () => [
      { header: { id: 'session-1', createdAt: 2 } },
      { header: { id: 'session-9', createdAt: 1 } },
    ],
  }).execute({ question: '在吗' }, runContext())
  assert.match(String(result.note ?? ''), /session-9 is locked/)
})

test('a total history failure explains itself', async () => {
  const result = await tool({
    readEvents: async () => {
      throw new Error('no log for this session')
    },
  }).execute({ question: '在吗' }, runContext())
  assert.equal(result.insufficient, true)
  assert.match(String(result.note ?? ''), /no log for this session/)
})

test('a session with no model route fails with an actionable message', async () => {
  await assert.rejects(() => tool({ resolveSelection: () => undefined }).execute({ question: '在吗' }, runContext()), /provider|模型/)
})

test('a call cancelled while the model streams returns cancelled', async () => {
  const controller = new AbortController()
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push(config)
      return {
        config,
        stream() {
          return (async function* generate() {
            controller.abort()
            yield { type: 'text-delta', index: 0, text: MODEL_REPLY }
          })()
        },
      }
    },
  }
  const result = await tool({ llm }).execute({ question: '在吗' }, { agent: { id: 'session-1' }, signal: controller.signal })
  assert.equal(result.cancelled, true)
})

test('a call cancelled during history reading returns cancelled', async () => {
  const controller = new AbortController()
  const llm = fakeLlm()
  const result = await tool({
    llm,
    readEvents: async () => {
      controller.abort()
      return USER_EVENTS
    },
  }).execute({ question: '在吗' }, { agent: { id: 'session-1' }, signal: controller.signal })
  assert.equal(result.cancelled, true)
  assert.equal(llm.calls.length, 0)
})

test('the insufficient and cancelled results carry the notice', async () => {
  const empty = await tool({ readEvents: async () => [] }).execute({ question: '在吗' }, runContext())
  const cancelled = await tool().execute({ question: '在吗' }, runContext({ aborted: true }))
  for (const value of [empty, cancelled]) {
    assert.ok(typeof value.disclaimer === 'string' && value.disclaimer.length > 10)
    assert.ok(tool().output.render({}, value)[0].text.includes(value.disclaimer))
  }
})

test('the output renderer produces readable text', () => {
  const value = {
    simulated: true,
    disclaimer: '这只是模拟，不是本人的真实发言。',
    candidates: [{ text: '先跑一遍看看', rationale: '短句习惯' }],
    confidence: 'medium',
    evidence: { messages: 10, characters: 100, sessions: 1, samples: 0 },
  }
  const blocks = tool().output.render({ question: '能上线吗' }, value)
  assert.equal(blocks[0].type, 'text')
  assert.ok(blocks[0].text.includes('先跑一遍看看'))
  assert.ok(blocks[0].text.includes('模拟'))
})
