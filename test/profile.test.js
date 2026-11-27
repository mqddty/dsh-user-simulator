import test from 'node:test'
import assert from 'node:assert/strict'

import { buildProfileTool } from '../lib/index.js'

const TEXTS = [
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

const EVENTS = TEXTS.map((text, index) => ({
  type: 'user/message',
  seq: index + 1,
  time: index + 1,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `rpc-${index + 1}` } },
}))

function tool(overrides = {}) {
  return buildProfileTool({ readEvents: async () => EVENTS, listRecords: async () => [], options: {}, ...overrides })
}

function runContext({ aborted = false } = {}) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  return { agent: { id: 'session-1' }, signal: controller.signal }
}

test('the profile tool is read-only and takes no arguments', () => {
  const definition = tool()
  assert.equal(definition.name, 'user_style_profile')
  assert.deepEqual(Object.keys(definition.parameters.properties), [])
})

test('the profile tool reports habits without calling a model', async () => {
  const result = await tool().execute({}, runContext())
  assert.equal(result.messages, TEXTS.length)
  assert.ok(result.characters > 0)
  assert.ok(result.avgChars > 0)
  assert.ok(result.topPhrases.some(entry => typeof entry.phrase === 'string' && entry.phrase.length > 0))
  assert.ok(Array.isArray(result.hedges))
  assert.equal(result.disclaimer, undefined)
})

test('the profile tool refuses to invent habits with no evidence', async () => {
  const result = await tool({ readEvents: async () => [] }).execute({}, runContext())
  assert.equal(result.insufficient, true)
  assert.equal(result.messages, 0)
  assert.ok(typeof result.note === 'string' && result.note.length > 10)
})

test('the profile tool needs an owning agent and honours cancellation', async () => {
  await assert.rejects(() => tool().execute({}, { agent: null, signal: new AbortController().signal }), /session|agent/i)
  const cancelled = await tool().execute({}, runContext({ aborted: true }))
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.messages, 0)
})

test('the profile tool renders statistics, never original sentences', () => {
  const blocks = tool().output.render({}, {
    messages: 10,
    characters: 200,
    sessions: 1,
    avgChars: 20,
    medianChars: 18,
    topPhrases: [{ phrase: '这个我觉得', count: 2 }],
    hedges: [{ term: '我觉得', count: 2 }],
    politeness: [{ term: '麻烦', count: 1 }],
  })
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /10/)
  assert.match(blocks[0].text, /这个我觉得/)
  assert.ok(!blocks[0].text.includes(TEXTS[0]), 'the report echoed a whole original sentence')
})

test('both tools say they only run when the user explicitly asks', async () => {
  const { buildTool } = await import('../lib/index.js')
  assert.match(tool().description, /明确|主动/)
  const simulation = buildTool({
    llm: { stream: () => (async function* generate() {})() },
    readEvents: async () => EVENTS,
    listRecords: async () => [],
    resolveSelection: () => ({ provider: 'p', model: 'm' }),
    options: {},
  })
  assert.match(simulation.description, /明确要求|主动要求/)
})
