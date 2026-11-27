import test from 'node:test'
import assert from 'node:assert/strict'

import { analyzeStyle, detectLanguage, pickSamples, renderStyleBrief } from '../lib/style.js'
import { capConfidence, parseSimulationReply } from '../lib/parse.js'
import { buildSimulationRequest, DISCLAIMER } from '../lib/prompt.js'
import {
  capTexts,
  mergeEvidence,
  readUserTurns,
  selectionFromEvents,
  sessionEventsOf,
  textOfContent,
  userTextsFromEvents,
} from '../lib/history.js'

/** Six hand-written user messages with deliberately repeated wording. */
const SAMPLES = [
  '这个我觉得可以先跑一下看看结果，不行再改。',
  '别急着定方案，先把数据拉出来对一遍？',
  '好的，我下午处理 👍',
  '这里为什么会报错？',
  '这个我觉得参数有点问题，先跑一下再定。',
  '麻烦把日志贴一下，谢谢',
]

// ---------------------------------------------------------------- style

test('analyzeStyle counts messages and characters', () => {
  const profile = analyzeStyle(SAMPLES)
  const chars = SAMPLES.reduce((total, text) => total + text.length, 0)
  assert.equal(profile.messages, 6)
  assert.equal(profile.characters, chars)
  assert.ok(profile.avgChars > 0)
  assert.ok(profile.medianChars >= 10 && profile.medianChars <= 25)
})

test('analyzeStyle measures tone and formatting', () => {
  const profile = analyzeStyle(SAMPLES)
  assert.ok(profile.questionRatio > 0.25 && profile.questionRatio <= 1)
  assert.ok(profile.emojiPerMessage > 0)
  assert.ok(profile.cjkRatio > 0.5)
  assert.equal(profile.listRatio, 0)
  assert.equal(profile.codeFenceRatio, 0)
})

test('analyzeStyle surfaces the longest repeated phrase', () => {
  const profile = analyzeStyle(SAMPLES)
  const repeated = profile.topPhrases.find(entry => entry.phrase === '这个我觉得')
  assert.ok(repeated, JSON.stringify(profile.topPhrases))
  assert.equal(repeated.count, 2)
  assert.ok(profile.topPhrases.every(entry => entry.count >= 2))
  assert.equal(new Set(profile.topPhrases.map(entry => entry.phrase)).size, profile.topPhrases.length)
})

test('analyzeStyle counts exclamations separately from questions', () => {
  const profile = analyzeStyle(['太好了！', '真的吗？', '就这样。', '不可能！'])
  assert.equal(profile.exclaimRatio, 0.5)
  assert.equal(profile.questionRatio, 0.25)
})

test('analyzeStyle counts hedging and politeness markers', () => {
  const profile = analyzeStyle(SAMPLES)
  assert.ok(profile.hedges.some(entry => entry.term === '我觉得' && entry.count === 2))
  assert.ok(profile.politeness.some(entry => entry.term === '麻烦'))
  assert.ok(profile.politeness.some(entry => entry.term === '谢谢'))
})

test('analyzeStyle is safe on empty and malformed input', () => {
  for (const input of [[], undefined, null, ['', '   '], [42, null]]) {
    const profile = analyzeStyle(input)
    assert.equal(profile.messages, 0)
    assert.equal(profile.avgChars, 0)
    assert.deepEqual(profile.topPhrases, [])
  }
})

test('renderStyleBrief names the sample size and stays bounded', () => {
  const brief = renderStyleBrief(analyzeStyle(SAMPLES))
  assert.match(brief, /6/)
  assert.ok(brief.length < 2000)
  assert.ok(renderStyleBrief(analyzeStyle([])).length > 0)
})

test('pickSamples caps count and length', () => {
  assert.equal(pickSamples(SAMPLES, 3).length, 3)
  assert.deepEqual(pickSamples([], 3), [])
  assert.deepEqual(pickSamples(undefined, 3), [])
  for (const sample of pickSamples(['long. '.repeat(120), 'short'], 2)) assert.ok(sample.length <= 320)
})

test('detectLanguage prefers the current conversation', () => {
  const corpus = analyzeStyle(['ship it on friday please', 'looks fine to me'])
  assert.equal(detectLanguage(corpus), 'en')
  assert.equal(detectLanguage(corpus, SAMPLES), 'zh')
  assert.equal(detectLanguage(analyzeStyle([])), 'zh')
})

// ---------------------------------------------------------------- parse

test('parses a well formed reply', () => {
  const raw = JSON.stringify({ candidates: [{ text: '先跑一遍再说', rationale: '短句' }], confidence: 'high' })
  const parsed = parseSimulationReply(raw, { maxCandidates: 3, maxChars: 300 })
  assert.equal(parsed.candidates[0].text, '先跑一遍再说')
  assert.equal(parsed.confidence, 'high')
  assert.equal(parsed.degraded, false)
})

test('tolerates fences and prose around the object', () => {
  const raw = 'Sure:\n```json\n{"candidates":[{"text":"行，我先看看"}],"confidence":"medium"}\n```\nDone.'
  const parsed = parseSimulationReply(raw, { maxCandidates: 3, maxChars: 300 })
  assert.equal(parsed.candidates[0].text, '行，我先看看')
  assert.equal(parsed.confidence, 'medium')
})

test('accepts bare strings and clamps the count', () => {
  const parsed = parseSimulationReply('{"candidates":["一","二","三"],"confidence":"high"}', { maxCandidates: 2, maxChars: 300 })
  assert.deepEqual(parsed.candidates.map(c => c.text), ['一', '二'])
  assert.equal(parsed.candidates[0].rationale, '')
})

test('degrades to one raw candidate when the model ignores the format', () => {
  const parsed = parseSimulationReply('行吧，那就先这样。', { maxCandidates: 3, maxChars: 300 })
  assert.equal(parsed.degraded, true)
  assert.equal(parsed.candidates[0].text, '行吧，那就先这样。')
  assert.equal(parsed.confidence, 'low')
})

test('empty model output yields no candidates', () => {
  for (const raw of ['', '   ', undefined, null]) {
    const parsed = parseSimulationReply(raw, { maxCandidates: 3, maxChars: 300 })
    assert.deepEqual(parsed.candidates, [])
    assert.equal(parsed.degraded, true)
  }
})

test('truncates long candidates and normalizes confidence', () => {
  const long = parseSimulationReply(JSON.stringify({ candidates: [{ text: '很'.repeat(400) }] }), { maxCandidates: 1, maxChars: 40 })
  assert.ok(long.candidates[0].text.length <= 41)
  assert.match(long.candidates[0].text, /…$/)
  for (const [given, expected] of [['HIGH', 'high'], ['very sure', 'low'], [undefined, 'low']]) {
    assert.equal(parseSimulationReply(JSON.stringify({ candidates: ['x'], confidence: given }), {}).confidence, expected)
  }
})

test('capConfidence never exceeds what the evidence supports', () => {
  assert.equal(capConfidence('high', 3), 'low')
  assert.equal(capConfidence('high', 12), 'medium')
  assert.equal(capConfidence('high', 40), 'high')
  assert.equal(capConfidence('low', 40), 'low')
})

// ---------------------------------------------------------------- prompt

const REQUEST = {
  question: '这个方案能不能下周上线？',
  context: '刚才讨论了排期和测试资源。',
  brief: '样本：12 条消息，共 300 字',
  samples: ['先跑一下再说', '别急着定'],
  candidates: 2,
  maxChars: 120,
  language: 'zh',
}

test('the system prompt carries the guard in both languages', () => {
  for (const language of ['zh', 'en']) {
    const { system } = buildSimulationRequest({ ...REQUEST, language })
    assert.ok(system.includes(DISCLAIMER[language]))
    assert.match(system, /发送|代发|send/i)
  }
})

test('the user payload carries question, brief, samples and budget', () => {
  const { user } = buildSimulationRequest(REQUEST)
  assert.ok(user.includes(REQUEST.question))
  assert.ok(user.includes(REQUEST.brief))
  assert.ok(user.includes(REQUEST.context))
  for (const sample of REQUEST.samples) assert.ok(user.includes(sample))
  assert.ok(user.includes('120'))
})

test('context is omitted when absent and a blank question is refused', () => {
  const { user } = buildSimulationRequest({ ...REQUEST, context: '' })
  assert.ok(!user.includes(REQUEST.context))
  assert.throws(() => buildSimulationRequest({ ...REQUEST, question: '   ' }), /question/i)
})

// ---------------------------------------------------------------- history

const USER_EVENT = text => ({
  type: 'user/message',
  seq: 1,
  time: 1,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-1' } },
})

test('textOfContent joins text blocks and ignores others', () => {
  assert.equal(textOfContent('plain'), 'plain')
  assert.equal(textOfContent([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(textOfContent(undefined), '')
})

test('readUserTurns keeps only the user own typing', () => {
  const events = [
    USER_EVENT('第一句'),
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'injected' }], source: { kind: 'system-prompt' } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'agent prompt' }], source: { kind: 'user' } } },
    USER_EVENT('第二句'),
  ]
  const strict = readUserTurns(events, { requireClientEvidence: true })
  assert.deepEqual(strict.texts, ['第一句', '第二句'])
  assert.equal(strict.rejected, 1)
})

test('sessionEventsOf prefers snapshotEvents then the legacy array', () => {
  assert.deepEqual(sessionEventsOf({ snapshotEvents: () => [1, 2] }), [1, 2])
  assert.deepEqual(sessionEventsOf({ events: [3] }), [3])
  assert.deepEqual(sessionEventsOf(undefined), [])
  assert.throws(() => sessionEventsOf({}), /snapshotEvents|events/i)
})

test('selectionFromEvents reads the last request header', () => {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'a', model: 'm1' } } } },
    { type: 'request/header', data: { header: { config: { provider: 'b', model: 'm2', reasoningEffort: 'max' } } } },
  ]
  assert.deepEqual(selectionFromEvents(events), { provider: 'b', model: 'm2', reasoningEffort: 'max' })
  assert.equal(selectionFromEvents([]), undefined)
})

test('capTexts keeps the newest messages within a budget', () => {
  const capped = capTexts(['a'.repeat(100), 'b'.repeat(80), 'c'.repeat(60)], 150)
  assert.ok(capped.texts.join('').length <= 150)
  assert.ok(capped.sliced + capped.dropped > 0)
  assert.deepEqual(capTexts([], 100), { texts: [], dropped: 0, sliced: 0 })
})

test('mergeEvidence caps messages, characters and single messages', () => {
  const merged = mergeEvidence({ current: ['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10)], others: ['d'.repeat(10), 'e'.repeat(10)], maxMessages: 4, maxChars: 1000 })
  assert.equal(merged.texts.length, 4)
  assert.equal(merged.droppedMessages, 1)

  const tight = mergeEvidence({ current: ['x'.repeat(100), 'y'.repeat(80)], others: [], maxMessages: 10, maxChars: 150, maxMessageChars: 1000 })
  assert.equal(tight.characters, 150)
  assert.equal(tight.slicedMessages, 1)

  const capped = mergeEvidence({ current: ['长'.repeat(100000)], others: [], maxMessages: 10, maxChars: 48000, maxMessageChars: 1000 })
  assert.equal(capped.texts[0].length, 1000)
  assert.equal(capped.truncatedMessages, 1)
})

test('userTextsFromEvents applies the same filters as readUserTurns', () => {
  assert.deepEqual(userTextsFromEvents([USER_EVENT('真实'), { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'tool' } } }]), ['真实'])
})
