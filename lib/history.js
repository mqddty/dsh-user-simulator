/**
 * Reading this person's own words back out of the session log.
 *
 * Everything here is pure: the plugin hands in an event array, and these
 * helpers decide which events are the user's own typing, which model route a
 * session was running on, and how much of it fits the evidence budget.
 *
 * @module dsh-user-simulator/history
 */

/**
 * The only message source that counts as this person's own typing.
 *
 * This is an allow-list on purpose. The harness also records notices, hook
 * output and injected context as `user/message` events; a deny-list let those
 * through and the profile learned the harness's voice instead of the user's.
 */
const OWN_SOURCE = 'user'

/**
 * Source fields a real client turn carries and a delegated task prompt does not.
 *
 * A subagent's own prompt is recorded as a `user/message` with
 * `source: { kind: 'user' }`, so `kind` alone cannot tell a person from an
 * agent. Real client input arrives over the transport and therefore carries at
 * least one of these identifiers.
 */
const CLIENT_MARKS = ['rpcId', 'clientTimeZone', 'clientId', 'requestId']

/**
 * Whether a message source looks like real client input.
 * @param {unknown} source - the event's message source.
 * @returns {boolean} true when the source names a client request.
 */
function hasClientMark(source) {
  if (source === null || typeof source !== 'object') return false
  return CLIENT_MARKS.some(mark => typeof source[mark] === 'string' && source[mark] !== '')
}

/**
 * The event array of one session, whichever harness line owns it.
 *
 * `Session.snapshotEvents()` is the current face; the `.events` array is what
 * older harness lines expose. A session that offers neither is a programming
 * error, not an empty log, so it throws rather than silently reporting "the
 * user never said anything".
 * @param {unknown} session - a live Session.
 * @returns {object[]} the session's events.
 * @throws when the object exposes neither read face.
 */
export function sessionEventsOf(session) {
  if (session === null || session === undefined) return []
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents()
    return Array.isArray(events) ? events : []
  }
  if (Array.isArray(session.events)) return session.events
  throw new Error(
    'dsh-user-simulator: the session exposes neither snapshotEvents() nor an events array, so the style evidence cannot be read.',
  )
}

/**
 * Flatten one message content payload into plain text.
 * @param {unknown} content - a string or a content-block array.
 * @returns {string} the text blocks joined with newlines.
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Line-anchored fingerprints of terminal output.
 *
 * These are deliberately strong signals only: a prompt, an npm log level, a
 * stack frame, a caret underline, an ANSI escape, a timestamp prefix. Length and
 * language are never used, because a long English sentence is still a sentence
 * a person wrote, and dropping it would silently distort the profile.
 */
const PASTE_MARKERS = [
  /^\s*PS [A-Za-z]:\\/m,
  /^\s*[A-Za-z]:\\[^\n>]{0,120}>\s/m,
  /^\s*npm (?:error|ERR!|notice|warn)\b/m,
  /^\s*(?:error|err!)\s+code\s+[A-Z0-9_]+\b/im,
  /^\s*at\s+\S+\s+\([^\n)]*:\d+:\d+\)\s*$/m,
  /^\s*\+ \S+@\d+\.\d+\.\d+/m,
  /^\s*\^+\s*$/m,
  /\u001b\[[0-9;]*m/,
  /^\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/m,
  /^\s*(?:Traceback \(most recent call last\)|Exception in thread)/m,
]

/**
 * Whether one message looks like terminal output the user pasted in.
 *
 * A real client turn that happens to be two lines of prose has none of the
 * markers above and stays untouched; a copied build log almost always has at
 * least one. Two non-empty lines are required so a stray word like "error"
 * typed mid-sentence is never treated as paste.
 * @param {unknown} text - one message.
 * @returns {boolean} true when the message carries a console fingerprint.
 */
export function looksLikePaste(text) {
  if (typeof text !== 'string') return false
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '')
  if (lines.length < 2) return false
  return PASTE_MARKERS.some(pattern => pattern.test(text))
}

/**
 * Collect the user's own turns, and count the ones rejected for lacking a
 * client mark or for being pasted terminal output.
 *
 * The counts matter: silently dropping turns would let the tool claim a clean
 * evidence set when it actually found and discarded delegated prompts or logs.
 * @param {unknown} events - session events.
 * @param {object} [options] - filtering options.
 * @param {boolean} [options.requireClientEvidence] - keep only turns that carry a client request mark.
 * @param {boolean} [options.dropPasted] - when false, keep pasted blocks too.
 * @returns {{ texts: string[], rejected: number, pasted: number }} kept turns and why the others were dropped.
 */
export function readUserTurns(events, options = {}) {
  if (!Array.isArray(events)) return { texts: [], rejected: 0, pasted: 0 }
  const requireClientEvidence = options.requireClientEvidence === true
  const dropPasted = options.dropPasted !== false
  const texts = []
  let rejected = 0
  let pasted = 0
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'user/message') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    const source = data.source
    if (source !== null && typeof source === 'object' && source.kind !== OWN_SOURCE) continue
    if (requireClientEvidence && !hasClientMark(source)) {
      rejected += 1
      continue
    }
    const text = textOfContent(data.content).trim()
    if (text === '') continue
    if (dropPasted && looksLikePaste(text)) {
      pasted += 1
      continue
    }
    texts.push(text)
  }
  return { texts, rejected, pasted }
}

/**
 * Collect the user's own messages from a session log.
 *
 * A `user/message` event carries the message itself in `data`, with a `source`
 * discriminator. Only `source.kind === 'user'` is this person's own typing:
 * injected context, hook notices and reminders are also recorded as user
 * messages, and training the profile on them makes the simulation sound like
 * the harness. A message with no source at all is kept, because that is a plain
 * user turn from a harness line that does not annotate turns.
 * @param {unknown} events - session events.
 * @param {object} [options] - filtering options.
 * @param {boolean} [options.requireClientEvidence] - keep only turns that carry a client request mark.
 * @returns {string[]} trimmed, non-empty user messages in log order.
 */
export function userTextsFromEvents(events, options = {}) {
  return readUserTurns(events, options).texts
}

/**
 * Placeholder removed once the real counting implementation landed.
 */

/**
 * Keep at most `budgetChars` of one session's own messages, newest first.
 *
 * A single chatty session must not be able to outvote every other one, so the
 * same per-session budget the other-session reader applies is applied to the
 * calling session too. The newest message is sliced to the remaining room when
 * that leaves a usable fragment; older ones are simply dropped and counted.
 * @param {unknown} texts - one session's user messages, oldest first.
 * @param {number} budgetChars - character budget for this session.
 * @returns {{ texts: string[], dropped: number, sliced: number }} the kept messages and what was lost.
 */
export function capTexts(texts, budgetChars) {
  const list = Array.isArray(texts) ? texts.filter(text => typeof text === 'string' && text !== '') : []
  const budget = Number.isFinite(budgetChars) ? Math.trunc(budgetChars) : 0
  if (budget <= 0 || list.length === 0) return { texts: list, dropped: 0, sliced: 0 }

  const kept = []
  let room = budget
  let dropped = 0
  let sliced = 0
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const text = list[index]
    if (text.length <= room) {
      kept.push(text)
      room -= text.length
      continue
    }
    if (room > 40) {
      kept.push(text.slice(0, room))
      sliced += 1
      dropped += index
    } else {
      dropped += index + 1
    }
    break
  }
  return { texts: kept.reverse(), dropped, sliced }
}

/**
 * The model route the session was last running on.
 *
 * The session's own request header is the authoritative answer: it records the
 * exact provider and model that produced this conversation, which is what
 * "reuse the current model and credentials" means.
 * @param {unknown} events - session events.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined} the route.
 */
export function selectionFromEvents(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object' || event.type !== 'request/header') continue
    const config = event.data?.header?.config
    if (config === null || typeof config !== 'object') continue
    if (typeof config.provider !== 'string' || typeof config.model !== 'string') continue
    if (config.provider === '' || config.model === '') continue
    const selection = { provider: config.provider, model: config.model }
    if (typeof config.reasoningEffort === 'string' && config.reasoningEffort !== '') selection.reasoningEffort = config.reasoningEffort
    return selection
  }
  return undefined
}

/**
 * Merge the current session's evidence with other sessions', under budgets.
 *
 * The current session comes first so a chatty history never crowds it out.
 * A long message is cut to the remaining room rather than dropped, because a
 * partial long message still carries register; a message with almost no room
 * left is dropped and counted.
 * @param {object} input - evidence sources and budgets.
 * @param {string[]} [input.current] - the current session's user messages.
 * @param {string[]} [input.others] - user messages read from other sessions.
 * @param {number} [input.maxMessages] - total message budget.
 * @param {number} [input.maxChars] - total character budget.
 * @param {number} [input.maxMessageChars] - per-message character budget.
 * @returns {{ texts: string[], sessions: number, characters: number, droppedMessages: number, truncatedMessages: number }} merged evidence.
 */
export function mergeEvidence(input = {}) {
  const current = Array.isArray(input.current) ? input.current : []
  const others = Array.isArray(input.others) ? input.others : []
  const maxMessages = Number.isFinite(input.maxMessages) ? Math.max(0, Math.trunc(input.maxMessages)) : 400
  const maxChars = Number.isFinite(input.maxChars) ? Math.max(0, Math.trunc(input.maxChars)) : 48000
  const maxMessageChars = Number.isFinite(input.maxMessageChars) ? Math.max(0, Math.trunc(input.maxMessageChars)) : 12000

  const texts = []
  let characters = 0
  let droppedMessages = 0
  let truncatedMessages = 0
  let slicedMessages = 0

  const take = text => {
    if (typeof text !== 'string') return
    let clean = text.trim()
    if (clean === '') return
    // One enormous message is capped on its own first: a single pasted file
    // would otherwise consume the whole budget and teach the profile nothing.
    if (maxMessageChars > 0 && clean.length > maxMessageChars) {
      clean = clean.slice(0, maxMessageChars)
      truncatedMessages += 1
    }
    if (texts.length >= maxMessages) {
      droppedMessages += 1
      return
    }
    const room = maxChars - characters
    if (clean.length <= room) {
      texts.push(clean)
      characters += clean.length
      return
    }
    if (room <= 40) {
      droppedMessages += 1
      return
    }
    texts.push(clean.slice(0, room))
    characters += room
    slicedMessages += 1
  }

  for (const text of current) take(text)
  for (const text of others) take(text)

  const sessions = [current, others].filter(
    list => Array.isArray(list) && list.some(text => typeof text === 'string' && text.trim() !== ''),
  ).length

  return { texts, sessions, characters, droppedMessages, truncatedMessages, slicedMessages }
}
