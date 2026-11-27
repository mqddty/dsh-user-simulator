/**
 * Tolerant reader for the simulator's model reply.
 *
 * The model is asked for one JSON object, but a small model occasionally
 * answers in prose or wraps its object in a fenced block. Losing the answer
 * would be worse than parsing it loosely, so extraction strips fences, takes
 * the outermost object it can find, and falls back to treating the whole reply
 * as a single candidate rather than inventing text.
 *
 * @module dsh-user-simulator/parse
 */

/** Confidence levels the tool reports, weakest first. */
const LEVELS = ['low', 'medium', 'high']

/**
 * Cut one candidate down to the requested budget.
 * @param {string} text - cleaned candidate text.
 * @param {number} maxChars - character budget, ellipsis included.
 * @returns {string} the text, shortened with `…` when it was too long.
 */
function trimTo(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1)}…`
}

/**
 * Normalize a model-provided confidence onto the reported scale.
 * @param {unknown} value - whatever the model said.
 * @param {'low' | 'medium' | 'high'} fallback - used when the value is unknown.
 * @returns {'low' | 'medium' | 'high'} a level the caller can rely on.
 */
function normalizeConfidence(value, fallback) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return LEVELS.includes(text) ? text : LEVELS.includes(fallback) ? fallback : 'low'
}

/**
 * Find the first parseable JSON object in a model reply.
 * @param {string} text - the raw reply.
 * @returns {object | undefined} the object, or undefined when there is none.
 */
function extractJson(text) {
  const withoutFences = text.replace(/```[a-zA-Z]*\s*/g, '')
  const start = withoutFences.indexOf('{')
  const end = withoutFences.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  try {
    const payload = JSON.parse(withoutFences.slice(start, end + 1))
    return payload !== null && typeof payload === 'object' ? payload : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the candidate list out of a parsed payload, accepting the shapes a
 * model plausibly produces.
 * @param {object} payload - the parsed JSON object.
 * @returns {unknown[]} the raw candidate entries.
 */
function candidateList(payload) {
  for (const key of ['candidates', 'replies', 'answers']) {
    const value = payload[key]
    if (Array.isArray(value)) return value
  }
  if (typeof payload.text === 'string') return [payload]
  return []
}

/**
 * Parse one model reply into reportable candidates.
 * @param {unknown} raw - the model's raw text.
 * @param {object} [options] - parsing limits.
 * @param {number} [options.maxCandidates] - how many candidates to keep.
 * @param {number} [options.maxChars] - character budget per candidate.
 * @param {'low' | 'medium' | 'high'} [options.fallbackConfidence] - used when unusable.
 * @returns {{ candidates: Array<{ text: string, rationale: string }>, confidence: 'low' | 'medium' | 'high', degraded: boolean }}
 */
export function parseSimulationReply(raw, options = {}) {
  const maxCandidates = Number.isFinite(options.maxCandidates) ? Math.max(0, Math.trunc(options.maxCandidates)) : 3
  const maxChars = Number.isFinite(options.maxChars) ? Math.trunc(options.maxChars) : 300
  const fallbackConfidence = normalizeConfidence(options.fallbackConfidence, 'low')
  const text = typeof raw === 'string' ? raw.trim() : ''

  if (text === '') return { candidates: [], confidence: fallbackConfidence, degraded: true }

  const payload = extractJson(text)
  if (payload === undefined) {
    return { candidates: [{ text: trimTo(text, maxChars), rationale: '' }], confidence: fallbackConfidence, degraded: true }
  }

  const candidates = []
  for (const entry of candidateList(payload)) {
    if (candidates.length >= maxCandidates) break
    const value = typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' ? entry.text : ''
    const clean = typeof value === 'string' ? value.trim() : ''
    if (clean === '') continue
    const rationale = entry !== null && typeof entry === 'object' && typeof entry.rationale === 'string' ? entry.rationale.trim() : ''
    candidates.push({ text: trimTo(clean, maxChars), rationale })
  }

  if (candidates.length === 0) {
    return { candidates: [{ text: trimTo(text, maxChars), rationale: '' }], confidence: fallbackConfidence, degraded: true }
  }

  return { candidates, confidence: normalizeConfidence(payload.confidence, fallbackConfidence), degraded: false }
}

/**
 * Cap a model-reported confidence by what the evidence can actually support.
 * @param {'low' | 'medium' | 'high'} claimed - the model's own confidence.
 * @param {number} evidenceMessages - how many of the user's messages were read.
 * @returns {'low' | 'medium' | 'high'} the lower of the two.
 */
export function capConfidence(claimed, evidenceMessages) {
  const ceiling = evidenceMessages >= 30 ? 2 : evidenceMessages >= 8 ? 1 : 0
  const rank = LEVELS.indexOf(normalizeConfidence(claimed, 'low'))
  return LEVELS[Math.min(rank, ceiling)]
}
