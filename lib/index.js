/**
 * dsh-user-simulator — the "对话模拟" plugin.
 *
 * Registers one Agent tool, `simulate_user_reply`. It reads the person's own
 * messages from the current session (and, when that is too thin, from recent
 * sessions), turns them into a deterministic style profile, then asks the
 * session's own model to draft what that person would probably answer.
 *
 * The tool is a drafting instrument only. It has no parameter and no code path
 * that sends, submits or publishes anything: the caller decides what to do
 * with the candidates.
 *
 * @module dsh-user-simulator
 */

import { capTexts, mergeEvidence, readUserTurns, selectionFromEvents, sessionEventsOf, userTextsFromEvents } from './history.js'
import { capConfidence, parseSimulationReply } from './parse.js'
import { buildSimulationRequest, DISCLAIMER } from './prompt.js'
import { analyzeStyle, detectLanguage, pickSamples, renderStyleBrief } from './style.js'

/** Cordis plugin name; also the loader row id this package mounts under. */
export const name = 'dsh-user-simulator'

/** Required services: the tool registry and the model seam. */
export const inject = ['tools', 'llm']

/** The model-facing tool name. */
export const TOOL_NAME = 'simulate_user_reply'

/** Tunables, overridable from the plugin row's `config` in `cordis.patch.yml`. */
const DEFAULTS = Object.freeze({
  candidates: 2,
  maxChars: 300,
  maxEvidenceMessages: 400,
  maxEvidenceChars: 48000,
  maxMessageChars: 12000,
  maxCharsPerSession: 12000,
  maxOtherSessions: 3,
  recentLanguageMessages: 12,
  sampleLimit: 6,
  maxSamples: 8,
  timeoutMs: 60000,
  soloEvidenceFloor: 8,
})

/** Why a candidate is the model's raw text instead of a parsed reply, per language. */
const DEGRADED_RATIONALE = {
  zh: '结构化解析失败：模型没有按约定返回 JSON 对象，这里把它的原文直接作为候选。',
  en: 'Structural parse failed: the model did not return the agreed JSON object, so its raw text stands in as the candidate.',
}

/** Output schema: every field the tool can report, all optional but `simulated`. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    simulated: { type: 'boolean', description: 'Always true: the payload is a simulation, never the user\'s real words.' },
    disclaimer: { type: 'string', description: 'The simulation notice the caller should keep attached to these candidates.' },
    question: { type: 'string', description: 'The question the candidates answer.' },
    candidates: {
      type: 'array',
      description: 'One to three candidate replies, most likely first.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', description: 'The candidate reply, in the user\'s voice.' },
          rationale: { type: 'string', description: 'Why this candidate sounds like the user.' },
        },
        required: ['text'],
      },
    },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'], description: 'How well the evidence supports these candidates.' },
    evidence: {
      type: 'object',
      additionalProperties: false,
      properties: {
        messages: { type: 'integer', description: 'How many of the user\'s own messages the profile was built from.' },
        characters: { type: 'integer', description: 'How many characters those messages held.' },
        sessions: { type: 'integer', description: 'How many sessions contributed evidence.' },
        samples: { type: 'integer', description: 'How many explicit samples the caller supplied.' },
        degraded: { type: 'string', description: 'Set when evidence collection had to be reduced, and why.' },
      },
    },
    style: {
      type: 'object',
      additionalProperties: true,
      description: 'The measured habits that shaped the candidates.',
    },
    model: {
      type: 'object',
      additionalProperties: true,
      description: 'The provider and model that produced the candidates.',
    },
    note: { type: 'string', description: 'Caveats about this result, including degraded or thin evidence.' },
    cancelled: { type: 'boolean', description: 'True when the call was cancelled before any candidate was produced.' },
    insufficient: { type: 'boolean', description: 'True when there was no evidence to build a profile from.' },
  },
}

/**
 * Read one tunable from the loader row's config, falling back to the default.
 * @param {unknown} config - the row config.
 * @param {string} key - a {@link DEFAULTS} key.
 * @returns {number} the resolved positive integer.
 */
function optionOf(config, key) {
  const value = config !== null && typeof config === 'object' ? config[key] : undefined
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : DEFAULTS[key]
}

/**
 * Resolve the complete option set for one activation.
 * @param {unknown} config - the loader row config.
 * @returns {typeof DEFAULTS} resolved options.
 */
function resolveOptions(config) {
  const options = {}
  for (const key of Object.keys(DEFAULTS)) options[key] = optionOf(config, key)
  return options
}

/**
 * Clamp a caller-supplied integer.
 * @param {unknown} value - the raw argument.
 * @param {number} min - lower bound.
 * @param {number} max - upper bound.
 * @param {number} fallback - used when the value is not a number.
 * @returns {number} a whole number inside the bounds.
 */
function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * The session id that owns one tool call.
 * @param {object} exec - the tool run context.
 * @returns {string | undefined} the session id, when there is one.
 */
function agentIdOf(exec) {
  const agent = exec?.agent
  if (agent === null || agent === undefined) return undefined
  const id = agent.id ?? agent.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * Normalize the model-facing arguments into a typed request.
 * @param {unknown} raw - the arguments the model supplied.
 * @param {typeof DEFAULTS} options - resolved plugin options.
 * @returns {object} the normalized request.
 * @throws when no question was supplied.
 */
function normalizeArgs(raw, options) {
  const args = raw !== null && typeof raw === 'object' ? raw : {}
  const question = typeof args.question === 'string' ? args.question.trim() : ''
  if (question === '') {
    throw new Error('simulate_user_reply needs a non-empty "question": describe the question or situation the user would be answering.')
  }
  const samples = Array.isArray(args.samples)
    ? args.samples
        .filter(sample => typeof sample === 'string' && sample.trim() !== '')
        .map(sample => sample.trim())
        .slice(0, options.maxSamples)
    : []
  return {
    question,
    context: typeof args.context === 'string' ? args.context.trim() : '',
    samples,
    candidates: clampInt(args.candidates, 1, 3, options.candidates),
    maxChars: clampInt(args.max_chars, 40, 2000, options.maxChars),
    useHistory: args.use_history === undefined ? true : args.use_history !== false,
  }
}

/**
 * How long the whole model call may take before it is abandoned.
 * @param {number} timeoutMs - the configured budget.
 * @param {AbortSignal | undefined} signal - the caller's cancellation.
 * @returns {{ controller: AbortController, done: () => void }} a linked controller and its cleanup.
 */
function linkedAbort(timeoutMs, signal) {
  const controller = new AbortController()
  const forward = () => controller.abort()
  if (signal !== undefined && signal !== null) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forward, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return {
    controller,
    done: () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', forward)
    },
  }
}

/**
 * Run one one-shot model call and collect its text.
 *
 * The registration-bound `prepareCall(...).stream(...)` path is preferred over
 * the public `llm.stream`: a plugin that installs an `llm/stream` listener may
 * legitimately replace the public method, and the prepared handle still routes
 * through the adapter.
 * @param {object} llm - the host llm service.
 * @param {object} request - route, prompt halves, cancellation and timeout.
 * @returns {Promise<string>} the model's text, concatenated from its deltas.
 */
async function streamReply(llm, request) {
  const { controller, done } = linkedAbort(request.timeoutMs, request.signal)
  try {
    const messages = [{ role: 'user', content: [{ type: 'text', text: request.user }] }]
    const call = { provider: request.provider, model: request.model }
    let stream
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall(call, controller.signal)
      stream = prepared.stream({ ...prepared.config, system: request.system, messages, signal: controller.signal })
    } else {
      stream = llm.stream({ ...call, system: request.system, messages, signal: controller.signal })
    }
    let text = ''
    let finish
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    if (finish?.kind === 'error') throw new Error(finish.failure?.message ?? 'the model reported an error')
    if (finish?.kind === 'aborted') throw new Error(finish.failure?.message ?? 'the model call was aborted')
    return text
  } catch (error) {
    if (controller.signal.aborted && !request.signal?.aborted) {
      throw new Error(`the model did not answer within ${request.timeoutMs}ms`)
    }
    throw error
  } finally {
    done()
  }
}

/**
 * Read the user's own messages from a few other recent sessions.
 *
 * Each contributing session is capped on its own, and its newest messages are
 * taken first: one long unrelated session must not be able to swallow the
 * evidence budget and drown out how the user talks now. One unreadable session
 * must not sink the rest either, so failures are swallowed per session.
 * @param {unknown} records - `sessionQuery.listSessions()` output.
 * @param {string} currentId - the session already read.
 * @param {(id: string) => Promise<object[]>} readEvents - event reader.
 * @param {number} limit - how many other sessions to read.
 * @param {number} perSessionChars - character budget for one contributing session.
 * @returns {Promise<{ texts: string[], failed: string[], skippedDelegated: number, overflowed: number, contributing: number, rejectedNoClient: number, pasted: number }>} evidence, plus why each gap happened.
 */
async function readOtherSessions(records, currentId, readEvents, limit, perSessionChars) {
  const empty = { texts: [], failed: [], skippedDelegated: 0, overflowed: 0, contributing: 0, rejectedNoClient: 0, pasted: 0 }
  if (!Array.isArray(records) || limit <= 0) return empty
  let skippedDelegated = 0
  const candidates = records
    .filter(record => record?.header?.id !== undefined && record.header.id !== currentId)
    .filter(record => {
      if (!isDelegatedSession(record)) return true
      skippedDelegated += 1
      return false
    })
    .sort((left, right) => (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0))
    .slice(0, limit)
  const texts = []
  const failed = []
  let overflowed = 0
  let contributing = 0
  let rejectedNoClient = 0
  let pasted = 0
  for (const record of candidates) {
    try {
      // A delegated session's prompt is stored as a `user/message` too, so the
      // client mark is the second net: only turns that arrived over the
      // transport count as this person's wording.
      const found = readUserTurns(await readEvents(record.header.id), { requireClientEvidence: true })
      rejectedNoClient += found.rejected
      pasted += found.pasted
      let room = perSessionChars
      const taken = []
      for (let index = found.texts.length - 1; index >= 0 && room > 0; index -= 1) {
        const text = found.texts[index]
        if (text.length > room) {
          overflowed += index + 1
          break
        }
        taken.push(text)
        room -= text.length
      }
      if (taken.length > 0) contributing += 1
      texts.push(...taken.reverse())
    } catch (error) {
      failed.push(`${record.header.id}: ${messageOf(error)}`)
    }
  }
  return { texts, failed, skippedDelegated, overflowed, contributing, rejectedNoClient, pasted }
}

/**
 * Whether the calling session is itself a delegated subagent session.
 *
 * A checker or teammate session records its own task prompt as a
 * `user/message`, so a tool called from there would otherwise learn the
 * dispatcher's wording. The session's own header is the authority.
 * @param {string} sessionId - the calling session.
 * @param {() => Promise<unknown>} listRecords - recent session records.
 * @returns {Promise<boolean>} true when the calling session was delegated.
 */
async function currentIsDelegated(sessionId, listRecords) {
  if (typeof listRecords !== 'function') return false
  try {
    const records = await listRecords()
    if (!Array.isArray(records)) return false
    const own = records.find(record => record?.header?.id === sessionId)
    return own !== undefined && isDelegatedSession(own)
  } catch {
    return false
  }
}

/**
 * Whether one session record belongs to a delegated agent rather than a person.
 *
 * Subagent sessions carry their origin in the header. Their prompts are not
 * this person's words, and learning from them would make the simulation sound
 * like an agent writing task instructions.
 * @param {unknown} record - one `SessionRecord`.
 * @returns {boolean} true when the session was delegated.
 */
function isDelegatedSession(record) {
  const header = record?.header
  if (header === null || header === undefined || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  return header.parentSession !== undefined && header.parentSession !== null
}

/**
 * Read the evidence both tools share.
 *
 * One place decides whose turns count — the caller's, other recent sessions',
 * delegated ones, injected ones — so the reply tool and the read-only profile
 * can never disagree about what was learned. The caller may cancel while the
 * log is being read; that is reported as `degraded` here and turned into a
 * cancelled result by the caller, which owns the wording.
 * @param {object} input - collaborators and the read policy.
 * @param {string} input.sessionId - the calling session.
 * @param {(id: string) => Promise<object[]>} input.readEvents - session event reader.
 * @param {() => Promise<unknown>} input.listRecords - recent session records.
 * @param {typeof DEFAULTS} input.options - resolved plugin options.
 * @param {boolean} input.useHistory - false to skip the log entirely.
 * @returns {Promise<{ events: object[], currentTexts: string[], contributing: number, degraded: string | undefined, merged: object }>} the evidence and how it was reduced.
 */
async function gatherEvidence(input) {
  const { sessionId, readEvents, listRecords, options, useHistory } = input
  let events = []
  let currentTexts = []
  let contributing = 0
  let degraded
  let merged = { texts: [], sessions: 0, characters: 0, droppedMessages: 0, truncatedMessages: 0, slicedMessages: 0 }
  if (!useHistory) return { events, currentTexts, contributing, degraded, merged }

  try {
    events = await readEvents(sessionId)
    if (await currentIsDelegated(sessionId, listRecords)) {
      const note = '当前会话本身是委派/子智能体会话，它的轮次不算用户本人的发言，已排除。'
      degraded = degraded === undefined ? note : `${degraded} ${note}`
    } else {
      // The client mark is required here too, not only for other sessions:
      // a dispatcher's prompt reaches the current session as a plain
      // `user/message`, and it is not this person's wording either.
      const turns = readUserTurns(events, { requireClientEvidence: true })
      currentTexts = turns.texts
      if (turns.rejected > 0) {
        const note = `当前会话有 ${turns.rejected} 条消息没有客户端标记，已排除（可能来自子智能体或注入）。`
        degraded = degraded === undefined ? note : `${degraded} ${note}`
      }
      if (turns.pasted > 0) {
        const note = `当前会话有 ${turns.pasted} 条疑似粘贴的日志，未计入风格。`
        degraded = degraded === undefined ? note : `${degraded} ${note}`
      }
      const capped = capTexts(currentTexts, options.maxCharsPerSession)
      if (capped.dropped > 0 || capped.sliced > 0) {
        currentTexts = capped.texts
        const parts = []
        if (capped.dropped > 0) parts.push(`跳过 ${capped.dropped} 条`)
        if (capped.sliced > 0) parts.push(`切短 ${capped.sliced} 条`)
        const note = `当前会话证据超出单会话上限（${options.maxCharsPerSession} 字），已${parts.join('、')}。`
        degraded = degraded === undefined ? note : `${degraded} ${note}`
      }
    }
    let others = []
    if (currentTexts.length < options.soloEvidenceFloor && typeof listRecords === 'function') {
      try {
        const read = await readOtherSessions(
          await listRecords(),
          sessionId,
          readEvents,
          options.maxOtherSessions,
          options.maxCharsPerSession,
        )
        others = read.texts
        contributing = read.contributing
        const reasons = []
        if (read.skippedDelegated > 0) {
          reasons.push(`${read.skippedDelegated} 个委派/子智能体会话没有计入（它们不是用户本人的发言）`)
        }
        if (read.rejectedNoClient > 0) {
          reasons.push(`有 ${read.rejectedNoClient} 条消息没有客户端标记，已排除（无法确认是本人输入的）`)
        }
        if (read.pasted > 0) {
          reasons.push(`有 ${read.pasted} 条疑似粘贴的日志未计入风格`)
        }
        if (read.overflowed > 0) {
          reasons.push(`有 ${read.overflowed} 条其他会话消息超出单会话上限被跳过`)
        }
        if (read.failed.length > 0) reasons.push(`有其他会话读不出来：${read.failed.join('；')}`)
        if (reasons.length > 0) {
          const note = `其他会话证据有缺口：${reasons.join('；')}。`
          degraded = degraded === undefined ? note : `${degraded} ${note}`
        }
      } catch (error) {
        const note = `读取其他会话失败，本次只用当前会话：${messageOf(error)}`
        degraded = degraded === undefined ? note : `${degraded} ${note}`
      }
    }
    merged = mergeEvidence({
      current: currentTexts,
      others,
      maxMessages: options.maxEvidenceMessages,
      maxChars: options.maxEvidenceChars,
      maxMessageChars: options.maxMessageChars,
    })
    if (merged.truncatedMessages > 0) {
      const note = `有 ${merged.truncatedMessages} 条消息过长，已按单条上限截断到 ${options.maxMessageChars} 字。`
      degraded = degraded === undefined ? note : `${note} ${degraded}`
    }
    if (merged.slicedMessages > 0) {
      const note = `有 ${merged.slicedMessages} 条消息因总字符预算被切短。`
      degraded = degraded === undefined ? note : `${note} ${degraded}`
    }
    if (merged.droppedMessages > 0) {
      const note = `证据超出预算，已截断 ${merged.droppedMessages} 条消息。`
      degraded = degraded === undefined ? note : `${note} ${degraded}`
    }
  } catch (error) {
    events = []
    degraded = `读取会话历史失败，本次不使用历史证据：${messageOf(error)}`
  }
  return { events, currentTexts, contributing, degraded, merged }
}

/**
 * The result for a call that had nothing to learn from.
 * @param {object} args - the normalized request.
 * @param {string} [degraded] - why evidence collection fell short, when known.
 * @param {'zh' | 'en'} [language] - language for the notice and the note.
 * @returns {object} a reportable, explicitly empty result.
 */
function insufficientResult(args, degraded, language = 'zh') {
  const note = '没有找到可用的本人原话，所以没有编造风格。先进行几轮真实对话，或者在 samples 里贴几条你平时会说的话，再来一次。'
  const result = {
    simulated: true,
    insufficient: true,
    disclaimer: DISCLAIMER[language],
    question: args.question,
    candidates: [],
    confidence: 'low',
    evidence: { messages: 0, characters: 0, sessions: 0, samples: args.samples.length },
    note,
  }
  if (degraded !== undefined) {
    result.evidence.degraded = degraded
    result.note = `${note}（原因：${degraded}）`
  }
  return result
}

/**
 * The result for a call the caller cancelled.
 * @param {object} args - the normalized request.
 * @param {'zh' | 'en'} [language] - language for the notice.
 * @returns {object} a cancelled result carrying no candidates.
 */
function cancelledResult(args, language = detectLanguage(analyzeStyle(args.samples))) {
  return {
    simulated: true,
    cancelled: true,
    disclaimer: DISCLAIMER[language],
    question: args.question,
    candidates: [],
    confidence: 'low',
    note: '调用已取消，没有生成候选回复。',
  }
}

/**
 * Render one tool result as the text the transcript shows.
 * @param {unknown} args - the arguments the model supplied.
 * @param {object} value - the tool's result value.
 * @returns {string} markdown-ish text with the simulation notice on top.
 */
function renderResultText(args, value) {
  if (value === null || typeof value !== 'object') return '对话模拟：没有可用结果。'
  const notice = typeof value.disclaimer === 'string' && value.disclaimer !== '' ? [`> ${value.disclaimer}`, ''] : []
  if (value.cancelled === true) return ['## 对话模拟 · 已取消', '', ...notice, value.note ?? ''].join('\n')
  if (value.insufficient === true) return ['## 对话模拟 · 证据不足', '', ...notice, value.note ?? ''].join('\n')

  const lines = ['## 对话模拟 · 模拟回答（非本人真实发言）', '', ...notice]
  const labels = ['A', 'B', 'C']
  const candidates = Array.isArray(value.candidates) ? value.candidates : []
  candidates.forEach((candidate, index) => {
    lines.push(`**候选 ${labels[index] ?? String(index + 1)}**`, '', candidate.text, '')
    if (typeof candidate.rationale === 'string' && candidate.rationale !== '') lines.push(`_依据：${candidate.rationale}_`, '')
  })
  if (candidates.length === 0) lines.push('_（没有产出候选）_', '')

  const evidence = value.evidence !== null && typeof value.evidence === 'object' ? value.evidence : {}
  const parts = [`${evidence.messages ?? 0} 条本人消息`, `${evidence.characters ?? 0} 字`, `${evidence.sessions ?? 0} 个会话`]
  if (evidence.samples !== undefined) parts.push(`${evidence.samples} 条手填样本`)
  lines.push(`置信度：${value.confidence ?? 'low'}`, `证据：${parts.join(' · ')}`)
  if (typeof evidence.degraded === 'string' && evidence.degraded !== '') lines.push(`降级说明：${evidence.degraded}`)
  if (value.model !== null && typeof value.model === 'object') lines.push(`模型：${value.model.provider}/${value.model.model}`)
  if (typeof value.note === 'string' && value.note !== '') lines.push('', value.note)
  return lines.join('\n')
}

/** Output schema for the read-only profile report. */
const PROFILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    messages: { type: 'integer', description: 'How many of the user\'s own session messages the profile was built from.' },
    characters: { type: 'integer', description: 'How many characters those messages held.' },
    sessions: { type: 'integer', description: 'How many sessions contributed evidence.' },
    avgChars: { type: 'integer', description: 'Mean message length in characters.' },
    medianChars: { type: 'integer', description: 'Median message length in characters.' },
    shortRatio: { type: 'number', description: 'Share of messages under 20 characters.' },
    mediumRatio: { type: 'number', description: 'Share of messages between 20 and 80 characters.' },
    longRatio: { type: 'number', description: 'Share of messages over 80 characters.' },
    questionRatio: { type: 'number', description: 'Share of messages that end as a question.' },
    exclaimRatio: { type: 'number', description: 'Share of messages that end with an exclamation.' },
    emojiPerMessage: { type: 'number', description: 'Emoji per message.' },
    listRatio: { type: 'number', description: 'Share of messages using list markup.' },
    codeFenceRatio: { type: 'number', description: 'Share of messages using code spans or fences.' },
    cjkRatio: { type: 'number', description: 'Share of characters that are CJK.' },
    newlineRate: { type: 'number', description: 'Share of multi-paragraph messages.' },
    topPhrases: {
      type: 'array',
      description: 'Repeated phrases, most frequent first.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { phrase: { type: 'string' }, count: { type: 'integer' } },
        required: ['phrase'],
      },
    },
    hedges: {
      type: 'array',
      description: 'Softening words and how often they were used.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { term: { type: 'string' }, count: { type: 'integer' } },
        required: ['term'],
      },
    },
    politeness: {
      type: 'array',
      description: 'Politeness markers and their counts.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { term: { type: 'string' }, count: { type: 'integer' } },
        required: ['term'],
      },
    },
    degraded: { type: 'string', description: 'Set when evidence collection had to be reduced, and why.' },
    note: { type: 'string', description: 'Caveats about these numbers.' },
    insufficient: { type: 'boolean', description: 'True when there was no evidence to measure.' },
    cancelled: { type: 'boolean', description: 'True when the call was cancelled before reading.' },
  },
}

/**
 * Round a ratio for a report that people read.
 * @param {number} value - a 0..1 ratio.
 * @returns {number} the ratio to three decimals.
 */
function round3(value) {
  return Number((Number.isFinite(value) ? value : 0).toFixed(3))
}

/**
 * Render one profile report as the text the transcript shows.
 *
 * Statistics only: the report never echoes the user's own sentences back at
 * them, so reading it cannot surprise anyone with their own words.
 * @param {object} value - the profile tool's result value.
 * @returns {string} markdown-ish text.
 */
function renderProfileText(value) {
  if (value === null || typeof value !== 'object') return '对话模拟：没有画像可查。'
  if (value.cancelled === true) return '对话模拟：调用已取消，没有读取画像。'
  if (value.insufficient === true) return ['## 对话模拟 · 还没有画像', '', value.note ?? ''].join('\n')

  const percent = ratio => `${((Number.isFinite(ratio) ? ratio : 0) * 100).toFixed(1)}%`
  const lines = [
    '## 对话模拟 · 学到的回答习惯',
    '',
    `样本：${value.messages ?? 0} 条本人消息 · ${value.characters ?? 0} 字 · ${value.sessions ?? 0} 个会话`,
    `长度：平均 ${value.avgChars ?? 0} 字（中位 ${value.medianChars ?? 0}）；短 ${percent(value.shortRatio)}、中 ${percent(value.mediumRatio)}、长 ${percent(value.longRatio)}`,
    `语气：疑问 ${percent(value.questionRatio)}、感叹 ${percent(value.exclaimRatio)}、表情 ${Number(value.emojiPerMessage ?? 0).toFixed(2)}/条`,
    `排版：多段 ${percent(value.newlineRate)}、列表 ${percent(value.listRatio)}、代码 ${percent(value.codeFenceRatio)}`,
    `语言：中文占比 ${percent(value.cjkRatio)}`,
  ]
  if (Array.isArray(value.topPhrases) && value.topPhrases.length > 0) {
    lines.push(`高频措辞：${value.topPhrases.map(entry => `${entry.phrase}(${entry.count})`).join('、')}`)
  }
  if (Array.isArray(value.hedges) && value.hedges.length > 0) lines.push(`软化词：${value.hedges.map(entry => entry.term).join('、')}`)
  if (Array.isArray(value.politeness) && value.politeness.length > 0) {
    lines.push(`礼貌用语：${value.politeness.map(entry => entry.term).join('、')}`)
  }
  if (typeof value.degraded === 'string' && value.degraded !== '') lines.push('', `降级说明：${value.degraded}`)
  if (typeof value.note === 'string' && value.note !== '') lines.push('', value.note)
  return lines.join('\n')
}

/**
 * Build the read-only profile tool over explicit dependencies.
 *
 * It never touches the model: measuring how the user writes is a local
 * computation, so asking "what have you learned about me" costs nothing and
 * cannot fail because a provider is down.
 * @param {object} deps - the tool's collaborators.
 * @param {(sessionId: string) => Promise<object[]>} deps.readEvents - session event reader.
 * @param {() => Promise<unknown>} [deps.listRecords] - recent session records.
 * @param {typeof DEFAULTS} [deps.options] - resolved plugin options.
 * @returns {object} a Cordis `ToolDefinition`.
 */
export function buildProfileTool(deps) {
  const options = { ...DEFAULTS, ...(deps.options ?? {}) }
  const { readEvents, listRecords } = deps

  return {
    name: 'user_style_profile',
    description:
      '查看已经学到的回答习惯统计。只读：不生成回复、不调用模型，返回句数、长短句比例、疑问与感叹比例、表情频率、高频措辞等数字。仅当用户主动问“你学到了我什么 / 我的回答风格是什么”时才调用；平时不要调用。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: PROFILE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderProfileText(value) }],
    },
    presentCall: () => ({ card: 'generic', title: 'user_style_profile', kind: 'other' }),
    async execute(_rawArgs, exec) {
      const sessionId = agentIdOf(exec)
      if (sessionId === undefined) {
        throw new Error('user_style_profile needs an owning agent session: it reads that session to measure how the user writes.')
      }
      const signal = exec?.signal
      if (signal?.aborted) return { cancelled: true, messages: 0, note: '调用已取消，没有读取画像。' }

      const { currentTexts, contributing, degraded, merged } = await gatherEvidence({
        sessionId,
        readEvents,
        listRecords,
        options,
        useHistory: true,
      })
      if (signal?.aborted) return { cancelled: true, messages: 0, note: '调用已取消，没有读取画像。' }

      const profile = analyzeStyle(merged.texts)
      const sessions = (currentTexts.length > 0 ? 1 : 0) + contributing
      if (profile.messages === 0) {
        const empty = {
          insufficient: true,
          messages: 0,
          characters: 0,
          sessions,
          note: '还没有读到可用的本人发言，暂时没有画像可给。先聊几轮真实对话，再来问一次。',
        }
        if (degraded !== undefined) empty.degraded = degraded
        return empty
      }

      const value = {
        messages: profile.messages,
        characters: profile.characters,
        sessions,
        avgChars: profile.avgChars,
        medianChars: profile.medianChars,
        shortRatio: round3(profile.shortRatio),
        mediumRatio: round3(profile.mediumRatio),
        longRatio: round3(profile.longRatio),
        questionRatio: round3(profile.questionRatio),
        exclaimRatio: round3(profile.exclaimRatio),
        emojiPerMessage: round3(profile.emojiPerMessage),
        listRatio: round3(profile.listRatio),
        codeFenceRatio: round3(profile.codeFenceRatio),
        cjkRatio: round3(profile.cjkRatio),
        newlineRate: round3(profile.newlineRate),
        topPhrases: profile.topPhrases.map(entry => ({ phrase: entry.phrase, count: entry.count })),
        hedges: profile.hedges.map(entry => ({ term: entry.term, count: entry.count })),
        politeness: profile.politeness.map(entry => ({ term: entry.term, count: entry.count })),
      }
      if (degraded !== undefined) value.degraded = degraded
      return value
    },
  }
}

/**
 * Build the tool definition over explicit dependencies.
 *
 * Dependencies are injected rather than read off `ctx`, so the whole tool can
 * be exercised in a unit test without a running harness.
 * @param {object} deps - the tool's collaborators.
 * @param {object} deps.llm - the host llm service.
 * @param {(sessionId: string) => Promise<object[]>} deps.readEvents - session event reader.
 * @param {() => Promise<unknown>} [deps.listRecords] - recent session records.
 * @param {(events: object[]) => Promise<object | undefined> | object | undefined} deps.resolveSelection - the model route.
 * @param {typeof DEFAULTS} [deps.options] - resolved plugin options.
 * @returns {object} a Cordis `ToolDefinition`.
 */
export function buildTool(deps) {
  const options = { ...DEFAULTS, ...(deps.options ?? {}) }
  const { llm, readEvents, listRecords, resolveSelection } = deps

  return {
    name: TOOL_NAME,
    description:
      '仅当用户明确要求「用我的语气回答某个具体问题 / 模拟我会怎么回答」时才调用。它读取用户本人的消息统计回答风格（句长、语气、标点、常用措辞），再复用当前会话的模型产出 1~3 条候选回复并给出依据与置信度。只用于预演与起草，绝不会代替用户发送；用户没有明确要求时不要调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          description: '要模拟回答的那个问题，或用户正面对的那句话、那个处境。',
        },
        context: {
          type: 'string',
          description: '可选的前文背景：这段对话之前聊了什么，帮助模型判断语气与立场。',
        },
        samples: {
          type: 'array',
          items: { type: 'string' },
          description: '可选的本人原话样本。当会话历史里还没什么你的发言时，用它补充风格证据。',
        },
        candidates: {
          type: 'integer',
          description: '要几条候选，1~3，默认 2。',
        },
        max_chars: {
          type: 'integer',
          description: '每条候选的大致字数上限，40~2000，默认 300。',
        },
        use_history: {
          type: 'boolean',
          description: '是否从会话历史里读取你的发言来建立风格画像，默认 true；设为 false 时只用 samples。',
        },
      },
      required: ['question'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => [{ type: 'text', text: renderResultText(args, value) }],
    },
    presentCall: args => {
      const question = args !== null && typeof args === 'object' && typeof args.question === 'string' ? args.question.trim() : ''
      return {
        card: 'generic',
        title: question === '' ? TOOL_NAME : question.length > 80 ? `${question.slice(0, 79)}…` : question,
        kind: 'other',
        rawInput: question === '' ? undefined : question,
      }
    },
    async execute(rawArgs, exec) {
      const sessionId = agentIdOf(exec)
      if (sessionId === undefined) {
        throw new Error('simulate_user_reply needs an owning agent session: it reads that session to learn how the user writes.')
      }
      const signal = exec?.signal
      const args = normalizeArgs(rawArgs, options)
      if (signal?.aborted) return cancelledResult(args)

      const gathered = await gatherEvidence({
        sessionId,
        readEvents,
        listRecords,
        options,
        useHistory: args.useHistory,
      })
      const { events, currentTexts, contributing, merged } = gathered
      const degraded = gathered.degraded

      // The caller may cancel while the log is being read; that is a cancelled
      // call, not a broken history.
      if (signal?.aborted) return cancelledResult(args)

      const evidenceTexts = [...merged.texts, ...args.samples]
      const profile = analyzeStyle(evidenceTexts)
      const languageSource = currentTexts.length > 0 ? currentTexts : args.samples
      const language = detectLanguage(profile, languageSource.slice(-options.recentLanguageMessages))
      const sessionCount = (currentTexts.length > 0 ? 1 : 0) + contributing
      // The floor is about the person's own session messages. Hand-picked
      // samples style the draft, but eight pasted lines are not eight turns of
      // history, and counting them as such would overstate the evidence.
      const sessionMessages = merged.texts.length
      if (profile.messages === 0) return insufficientResult(args, degraded, language)

      let selection
      try {
        selection = await resolveSelection(events)
      } catch {
        selection = undefined
      }
      const provider = selection?.provider
      const model = selection?.model
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
        throw new Error(
          '对话模拟：当前会话没有可用的模型路由（provider/model）。先随便聊一句让会话带上模型，或检查 cordis.patch.yml 里的 agent-default-model。',
        )
      }

      // Thin evidence asks for fewer candidates rather than more variations of
      // a guess: the spec prefers one honest draft over three confident ones.
      const wantedCandidates = sessionMessages < options.soloEvidenceFloor ? 1 : args.candidates
      const request = buildSimulationRequest({
        question: args.question,
        context: args.context,
        brief: renderStyleBrief(profile),
        samples: pickSamples(evidenceTexts, options.sampleLimit),
        candidates: wantedCandidates,
        maxChars: args.maxChars,
        language,
      })

      let reply
      try {
        reply = await streamReply(llm, {
          provider,
          model,
          system: request.system,
          user: request.user,
          signal,
          timeoutMs: options.timeoutMs,
        })
      } catch (error) {
        if (signal?.aborted) return cancelledResult(args, language)
        throw new Error(
          `对话模拟：模型调用失败（${provider}/${model}）：${messageOf(error)}。请确认该 provider 的凭据与模型可用，或在 cordis.patch.yml 里换一个 agent-default-model。`,
        )
      }
      if (signal?.aborted) return cancelledResult(args, language)

      const parsed = parseSimulationReply(reply, { maxCandidates: wantedCandidates, maxChars: args.maxChars })
      if (parsed.degraded && parsed.candidates.length === 0) {
        throw new Error(
          `对话模拟：模型返回了空回复（${provider}/${model}），这次没有候选可给。请重试；持续为空就在 cordis.patch.yml 里换一个 agent-default-model。`,
        )
      }
      if (parsed.degraded) parsed.candidates[0].rationale = DEGRADED_RATIONALE[language]
      const value = {
        simulated: true,
        disclaimer: DISCLAIMER[language],
        question: args.question,
        candidates: parsed.candidates,
        confidence: capConfidence(parsed.confidence, sessionMessages),
        evidence: {
          messages: sessionMessages,
          characters: merged.characters,
          sessions: sessionCount,
          samples: args.samples.length,
        },
        style: {
          avgChars: profile.avgChars,
          medianChars: profile.medianChars,
          questionRatio: Number(profile.questionRatio.toFixed(3)),
          emojiPerMessage: Number(profile.emojiPerMessage.toFixed(3)),
          topPhrases: profile.topPhrases.slice(0, 6).map(entry => entry.phrase),
        },
        model: { provider, model },
      }

      const notes = []
      if (degraded !== undefined) {
        value.evidence.degraded = degraded
        notes.push(degraded)
      }
      if (parsed.degraded) notes.push('模型输出不是预期的 JSON 结构，已降级为单条原文候选。')
      if (sessionMessages < options.soloEvidenceFloor) {
        notes.push(`会话历史里只有 ${sessionMessages} 条本人消息，风格把握有限，建议按你自己的判断改一改再发。`)
      }
      if (notes.length > 0) value.note = notes.join(' ')
      return value
    },
  }
}

/**
 * One-line description of an error, for embedding in a reportable message.
 * @param {unknown} error - anything thrown.
 * @returns {string} its message, or its string form.
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error)
}

/**
 * Install the plugin: read the row config and register the tool.
 * @param {object} ctx - the plugin context.
 * @param {unknown} config - the loader row config.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  const sessionQuery = safeGet(ctx, 'sessionQuery')
  const agentDefaultModel = safeGet(ctx, 'agentDefaultModel')

  const readEvents = async sessionId => {
    const live = safeGet(ctx, 'sessions')?.get?.(sessionId)
    if (live !== undefined) return sessionEventsOf(live)
    if (typeof sessionQuery?.readSession === 'function') {
      const snapshot = await sessionQuery.readSession(sessionId)
      return Array.isArray(snapshot?.events) ? snapshot.events : []
    }
    return []
  }

  const listRecords = async () => (typeof sessionQuery?.listSessions === 'function' ? sessionQuery.listSessions() : [])

  const resolveSelection = async events => {
    const fromLog = selectionFromEvents(events)
    if (fromLog !== undefined) return fromLog
    try {
      const current = agentDefaultModel?.currentSelection?.()
      if (typeof current?.provider === 'string' && typeof current?.model === 'string') return current
    } catch {
      // A missing default selection is reported by the caller as "no route".
    }
    return undefined
  }

  const simulation = buildTool({ llm: ctx.llm, readEvents, listRecords, resolveSelection, options })
  const profile = buildProfileTool({ readEvents, listRecords, options })
  ctx.effect(() => {
    const disposeProfile = ctx.tools.register(profile)
    const disposeSimulation = ctx.tools.register(simulation)
    return () => {
      disposeSimulation()
      disposeProfile()
    }
  }, 'dsh-user-simulator: simulate_user_reply + user_style_profile tools')
}

/**
 * Read an optional service without failing activation when it is absent.
 * @param {object} ctx - the plugin context.
 * @param {string} key - the service name.
 * @returns {any} the service, or undefined.
 */
function safeGet(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}
