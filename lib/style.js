/**
 * Deterministic, offline style fingerprinting for one person's own words.
 *
 * Nothing here calls a model: every number is a plain count over the text the
 * user actually typed, so the profile can be explained, cached and tested.
 * The profile is deliberately small — it travels inside a prompt, so its
 * rendered brief must stay bounded (see {@link renderStyleBrief}).
 *
 * @module dsh-user-simulator/style
 */

/** CJK ideograph range used by the Chinese, Japanese and Korean scripts. */
const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/

/** The same range, global, for counting every CJK character. */
const CJK_GLOBAL = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu

/** Emoji and pictographs as Unicode defines them. */
const EMOJI = /\p{Extended_Pictographic}/gu

/** Words this person uses to soften or hedge a claim. */
const HEDGES = ['我觉得', '可能', '应该', '大概', '也许', '感觉', '似乎', '估计', '好像', '不确定']

/** Words that signal politeness markers in daily chat. */
const POLITENESS = ['麻烦', '谢谢', '请', '辛苦', '拜托', '感谢', '多谢']

/** Shortest and longest repeated phrase the extractor reports. */
const PHRASE_MIN = 2
const PHRASE_MAX = 6

/** How much text the phrase extractor reads; bounds the n-gram map size. */
const PHRASE_SOURCE_LIMIT = 24000

/** Phrases kept per profile. */
const PHRASE_LIMIT = 12

/** Candidates examined before redundant sub-phrases are dropped. */
const PHRASE_CANDIDATE_LIMIT = 160

/** Longest sample handed to the model as a few-shot example. */
const SAMPLE_LIMIT = 300

/** Samples shorter than this carry no style signal. */
const SAMPLE_MIN = 4

/**
 * Keep only the usable strings from whatever the caller passed.
 * @param {unknown} texts - candidate texts.
 * @returns {string[]} trimmed, non-empty strings.
 */
function normalizeTexts(texts) {
  if (!Array.isArray(texts)) return []
  const out = []
  for (const text of texts) {
    if (typeof text !== 'string') continue
    const trimmed = text.trim()
    if (trimmed !== '') out.push(trimmed)
  }
  return out
}

/**
 * A ratio that never divides by zero.
 * @param {number} part - numerator.
 * @param {number} total - denominator.
 * @returns {number} 0 when there is nothing to divide by.
 */
function ratio(part, total) {
  return total > 0 ? part / total : 0
}

/**
 * Rounded median of a numeric list.
 * @param {number[]} values - numbers, possibly empty.
 * @returns {number} 0 for an empty list.
 */
function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
  return Math.round(value)
}

/**
 * Count occurrences of each marker term across every text.
 * @param {string[]} texts - the user's messages.
 * @param {string[]} terms - markers to count.
 * @returns {Array<{ term: string, count: number }>} non-zero counts, highest first.
 */
function countTerms(texts, terms) {
  const joined = texts.join('\n')
  const found = []
  for (const term of terms) {
    let count = 0
    let from = 0
    for (;;) {
      const at = joined.indexOf(term, from)
      if (at === -1) break
      count += 1
      from = at + term.length
    }
    if (count > 0) found.push({ term, count })
  }
  return found.sort((left, right) => right.count - left.count || right.term.length - left.term.length)
}

/**
 * Extract the phrases this person repeats, preferring the longest form of a
 * repeated run so the brief shows "这个我觉得" instead of six overlapping
 * fragments of it.
 * @param {string[]} texts - the user's messages.
 * @returns {Array<{ phrase: string, count: number }>} at most {@link PHRASE_LIMIT} entries.
 */
function extractPhrases(texts) {
  const source = texts.join('\n').slice(0, PHRASE_SOURCE_LIMIT)
  if (source === '') return []

  const counts = new Map()
  for (const run of source.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []) {
    for (let length = PHRASE_MIN; length <= PHRASE_MAX; length += 1) {
      for (let start = 0; start + length <= run.length; start += 1) {
        const gram = run.slice(start, start + length)
        counts.set(gram, (counts.get(gram) ?? 0) + 1)
      }
    }
  }
  for (const word of source.toLowerCase().match(/[a-z][a-z'-]{2,}/g) ?? []) {
    counts.set(word, (counts.get(word) ?? 0) + 1)
  }

  const repeated = []
  for (const [phrase, count] of counts) {
    if (count >= 2) repeated.push({ phrase, count })
  }
  repeated.sort(
    (left, right) =>
      right.count - left.count ||
      right.phrase.length - left.phrase.length ||
      (left.phrase < right.phrase ? -1 : left.phrase > right.phrase ? 1 : 0),
  )

  const kept = []
  for (const entry of repeated.slice(0, PHRASE_CANDIDATE_LIMIT)) {
    const redundant = kept.some(
      other => other.count >= entry.count && other.phrase.length > entry.phrase.length && other.phrase.includes(entry.phrase),
    )
    if (!redundant) kept.push(entry)
    if (kept.length >= PHRASE_LIMIT) break
  }
  return kept
}

/**
 * Build the style profile for one person.
 * @param {unknown} texts - that person's own messages, newest first.
 * @returns {object} a plain-JSON profile; every field is 0/[] for empty input.
 */
export function analyzeStyle(texts) {
  const list = normalizeTexts(texts)
  const messages = list.length
  const lengths = list.map(text => text.length)
  const characters = lengths.reduce((total, length) => total + length, 0)
  const cjkCharacters = (list.join('').match(new RegExp(CJK, 'gu')) ?? []).length
  const emoji = list.join('').match(EMOJI) ?? []

  return {
    messages,
    characters,
    avgChars: messages > 0 ? Math.round(characters / messages) : 0,
    medianChars: median(lengths),
    shortRatio: ratio(lengths.filter(length => length < 20).length, messages),
    mediumRatio: ratio(lengths.filter(length => length >= 20 && length <= 80).length, messages),
    longRatio: ratio(lengths.filter(length => length > 80).length, messages),
    questionRatio: ratio(list.filter(text => /[?？]\s*$|[吗呢吧么]\s*[。.！!]?\s*$/.test(text)).length, messages),
    exclaimRatio: ratio(list.filter(text => /[!！]\s*$/.test(text)).length, messages),
    emojiPerMessage: ratio(emoji.length, messages),
    codeFenceRatio: ratio(list.filter(text => /```|`/.test(text)).length, messages),
    listRatio: ratio(list.filter(text => /^\s*(?:[-*+]|\d+[.)])\s/m.test(text)).length, messages),
    cjkRatio: ratio(cjkCharacters, characters),
    newlineRate: ratio(list.filter(text => text.includes('\n')).length, messages),
    hedges: countTerms(list, HEDGES),
    politeness: countTerms(list, POLITENESS),
    topPhrases: extractPhrases(list),
  }
}

/**
 * Which language the model should write the simulated reply in.
 *
 * The corpus decides when nothing more specific is available, but a person's
 * whole history is not the right signal: one long English session would make a
 * Chinese user's next simulation come back in English. When the caller can name
 * the messages of the *current* conversation, those win.
 * @param {object} profile - an {@link analyzeStyle} result.
 * @param {unknown} [recentTexts] - the latest messages of the current conversation.
 * @returns {'zh' | 'en'} the dominant script, defaulting to Chinese.
 */
export function detectLanguage(profile, recentTexts) {
  const recent = normalizeTexts(recentTexts)
  if (recent.length > 0) {
    const joined = recent.join('')
    const cjk = (joined.match(CJK_GLOBAL) ?? []).length
    return cjk / joined.length >= 0.15 ? 'zh' : 'en'
  }
  const cjkRatio = profile?.cjkRatio ?? 0
  const characters = profile?.characters ?? 0
  if (characters === 0) return 'zh'
  return cjkRatio >= 0.15 ? 'zh' : 'en'
}

/**
 * Percentage with one decimal, for the human-readable brief.
 * @param {number} value - a 0..1 ratio.
 * @returns {string} e.g. `"33.3%"`.
 */
function percent(value) {
  return `${(value * 100).toFixed(1)}%`
}

/**
 * Render the profile as prompt-ready text.
 *
 * The brief is what the model actually reads, so it states the evidence size
 * first: a model that sees "6 条消息" knows to hedge, while one that sees
 * "300 条消息" may commit to a register.
 * @param {object} profile - an {@link analyzeStyle} result.
 * @returns {string} a bounded, human-readable brief.
 */
export function renderStyleBrief(profile) {
  const safe = profile ?? analyzeStyle([])
  const messages = safe.messages ?? 0
  const lines = [`样本：${messages} 条本人消息，共 ${safe.characters ?? 0} 字。`]
  if (messages === 0) {
    lines.push('证据不足：没有可用的本人原话，任何推断都只是最粗略的猜测。')
    return lines.join('\n')
  }

  lines.push(
    `长度：平均 ${safe.avgChars} 字（中位 ${safe.medianChars}）；短句 ${percent(safe.shortRatio)}、中句 ${percent(safe.mediumRatio)}、长句 ${percent(safe.longRatio)}。`,
    `语气：疑问句 ${percent(safe.questionRatio)}、感叹句 ${percent(safe.exclaimRatio)}、表情 ${safe.emojiPerMessage.toFixed(2)} 个/条。`,
    `排版：多段 ${percent(safe.newlineRate)}、列表 ${percent(safe.listRatio)}、代码 ${percent(safe.codeFenceRatio)}。`,
    `语言：中文字符占比 ${percent(safe.cjkRatio)}。`,
  )
  if (safe.topPhrases.length > 0) {
    lines.push(`高频措辞：${safe.topPhrases.map(entry => `${entry.phrase}(${entry.count})`).join('、')}。`)
  }
  if (safe.hedges.length > 0) {
    lines.push(`口头软化：${safe.hedges.map(entry => entry.term).join('、')}。`)
  }
  if (safe.politeness.length > 0) {
    lines.push(`礼貌用语：${safe.politeness.map(entry => entry.term).join('、')}。`)
  }
  return lines.join('\n')
}

/**
 * Pick representative samples, spread across the length range.
 *
 * Sorting by length and then taking evenly spaced indices gives the model both
 * a terse and a verbose example instead of six near-duplicates.
 * @param {unknown} texts - that person's own messages.
 * @param {number} limit - how many samples to return.
 * @returns {string[]} at most `limit` samples, each capped at {@link SAMPLE_LIMIT}.
 */
export function pickSamples(texts, limit = 6) {
  const usable = normalizeTexts(texts).filter(text => text.length >= SAMPLE_MIN)
  if (usable.length === 0 || limit <= 0) return []
  const sorted = [...usable].sort((left, right) => left.length - right.length)
  const wanted = Math.min(limit, sorted.length)
  const picked = []
  for (let index = 0; index < wanted; index += 1) {
    const at = wanted === 1 ? sorted.length - 1 : Math.round((index * (sorted.length - 1)) / (wanted - 1))
    const sample = sorted[at]
    if (!picked.includes(sample)) picked.push(sample)
  }
  return picked.slice(0, limit).map(sample => (sample.length > SAMPLE_LIMIT ? `${sample.slice(0, SAMPLE_LIMIT - 1)}…` : sample))
}
