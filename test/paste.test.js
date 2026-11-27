import test from 'node:test'
import assert from 'node:assert/strict'

import { looksLikePaste, readUserTurns, userTextsFromEvents } from '../lib/history.js'

/** Wrap three lines of plain text as one user message. */
function message(text, source = { kind: 'user', rpcId: 'rpc-1' }) {
  return {
    type: 'user/message',
    seq: 1,
    time: 1,
    data: { role: 'user', content: [{ type: 'text', text }], source },
  }
}

const NPM_LOG = [
  'npm notice package: dsh-user-simulator@0.2.0',
  'npm notice Tarball Contents',
  'npm error code E403',
  'npm error 403 Forbidden - PUT https://registry.npmjs.org/dsh-user-simulator',
].join('\n')

const STACK_TRACE = [
  'Error: connect ECONNREFUSED 127.0.0.1:443',
  '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1595:16)',
  '    at Socket.connect (node:net:1234:5)',
].join('\n')

const POWERSHELL = ['PS D:\\deepseekH\\dsh-user-simulator> npm.cmd publish', 'exit=1'].join('\n')

test('terminal log blocks are recognised as paste', () => {
  assert.equal(looksLikePaste(NPM_LOG), true)
  assert.equal(looksLikePaste(STACK_TRACE), true)
  assert.equal(looksLikePaste(POWERSHELL), true)
})

test('ordinary writing is not mistaken for paste', () => {
  const cases = [
    '这个我觉得可以先跑一下看看结果，不行再改。',
    '第一行\n第二行\n第三行', // a genuine multi-line Chinese message
    'I think we should ship it on Friday and see what happens.', // single-line English
    '好的\n那我下午处理\n麻烦你了',
  ]
  for (const text of cases) assert.equal(looksLikePaste(text), false, `false positive: ${text}`)
})

test('a short paste-like fragment with no strong marker is kept', () => {
  assert.equal(looksLikePaste('error'), false)
  assert.equal(looksLikePaste('npm'), false)
  assert.equal(looksLikePaste(''), false)
  assert.equal(looksLikePaste('这个报错 error 我看到了'), false)
})

test('readUserTurns excludes pasted blocks and counts them', () => {
  const events = [message('这个我觉得先跑一下'), message(NPM_LOG), message('好的，我下午处理'), message(STACK_TRACE)]
  const result = readUserTurns(events, { requireClientEvidence: true })
  assert.deepEqual(result.texts, ['这个我觉得先跑一下', '好的，我下午处理'])
  assert.equal(result.pasted, 2)
})

test('readUserTurns can be told to keep pasted blocks', () => {
  const events = [message(NPM_LOG)]
  const result = readUserTurns(events, { requireClientEvidence: true, dropPasted: false })
  assert.equal(result.texts.length, 1)
  assert.equal(result.pasted, 0)
})

test('userTextsFromEvents applies the same paste filter', () => {
  const events = [message('这个我觉得先跑一下'), message(NPM_LOG)]
  assert.deepEqual(userTextsFromEvents(events), ['这个我觉得先跑一下'])
})

test('readUserTurns always reports a pasted count', () => {
  assert.equal(readUserTurns([]).pasted, 0)
  assert.equal(readUserTurns(undefined).pasted, 0)
  assert.equal(readUserTurns([message('正常一句')]).pasted, 0)
})
