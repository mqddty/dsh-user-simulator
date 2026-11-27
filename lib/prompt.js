/**
 * Prompt assembly for the simulator.
 *
 * Two hard rules shape every prompt: the output is a *simulation* and must be
 * labelled as one, and nothing may be sent on the user's behalf. Both rules
 * live in the system prompt and in the exported {@link DISCLAIMER} so the tool
 * result can repeat them to the human.
 *
 * @module dsh-user-simulator/prompt
 */

/** The sentence that marks a simulated reply as simulated, per language. */
export const DISCLAIMER = {
  zh: '这只是根据你过去的表达方式推断出的模拟回答，不是你的真实发言，也不会被自动发送。',
  en: 'This is a simulated reply inferred from your past wording: not your real words, and nothing is sent automatically.',
}

/** Model-facing system prompts, one per supported output language. */
const SYSTEM = {
  zh: [
    '你是「对话模拟」引擎。你的任务只有一个：根据给出的「用户表达画像」，模拟这位用户在被问到某个问题时最可能怎么回答。',
    '',
    '硬性约束：',
    `1. 输出只是模拟。${DISCLAIMER.zh}不得声称这些是用户本人说过、同意过或承诺过的话。`,
    '2. 绝对禁止代发：不要提议、不要执行，也不要输出任何发送、提交、发布或调用工具的动作。你只产出候选文本。',
    '3. 严格贴合画像里的长度、语气、标点、表情和用词习惯。用户写短句就别写成段落；用户口语化就别写成公文。',
    '4. 只用画像与样本里出现过的信息。不要编造用户的经历、立场、隐私、数字或承诺。',
    '5. 证据薄的时候，在 rationale 里直说把握不大，不要假装确定。',
    '',
    '输出格式：只输出一个 JSON 对象，前后不要任何其他文字。',
    '{"candidates":[{"text":"候选回答原文","rationale":"这条为什么像这位用户，指出具体依据"}],"confidence":"low|medium|high"}',
  ].join('\n'),
  en: [
    'You are the conversation-simulation engine. You have exactly one job: given the user profile below, simulate how this person would most likely answer the question they were asked.',
    '',
    'Hard rules:',
    `1. The output is a simulation. ${DISCLAIMER.en} Never claim these words are theirs or that they agreed to anything.`,
    '2. Never send anything on their behalf: do not propose, perform, or describe any send, submit, publish or tool-call action. Produce candidate text only.',
    '3. Match the profile exactly: message length, register, punctuation, emoji and vocabulary. Short messages stay short; casual stays casual.',
    '4. Use only what the profile and samples contain. Never invent experiences, opinions, private facts, numbers or promises.',
    '5. When the evidence is thin, say so in the rationale instead of sounding certain.',
    '',
    'Output format: one JSON object and nothing else.',
    '{"candidates":[{"text":"the candidate reply","rationale":"why this sounds like them, citing concrete evidence"}],"confidence":"low|medium|high"}',
  ].join('\n'),
}

/** Section headings, per language. */
const HEADINGS = {
  zh: { question: '【要模拟的问题】', context: '【前文背景】', profile: '【用户表达画像】', samples: '【本人原话样本】', rules: '【要求】' },
  en: { question: '## The question to answer', context: '## Context', profile: '## User profile', samples: '## Verbatim samples from this user', rules: '## Requirements' },
}

/**
 * Render the instruction block that fixes the count and length budget.
 * @param {'zh' | 'en'} language - prompt language.
 * @param {number} candidates - how many candidates to ask for.
 * @param {number} maxChars - per-candidate character budget.
 * @returns {string[]} bullet lines.
 */
function requirementLines(language, candidates, maxChars) {
  if (language === 'en') {
    return [
      `- Write only what this person would actually type into a chat box, never an essay.`,
      `- Produce exactly ${candidates} candidate repl${candidates === 1 ? 'y' : 'ies'}, each at most about ${maxChars} characters.`,
      '- Give each candidate one rationale sentence naming the specific habit it follows.',
      '- Output the JSON object only: no preamble, no markdown fence, no explanation outside it.',
    ]
  }
  return [
    '- 只写这位用户会直接打进聊天框的那种话，不要写成作文或报告。',
    `- 给出 ${candidates} 条候选，每条不超过约 ${maxChars} 字。`,
    '- 每条候选配一句 rationale，指出它依据画像里的哪一点。',
    '- 只输出那个 JSON 对象：不要开场白、不要 markdown 围栏、不要在对象外解释。',
  ]
}

/**
 * Build the one model request behind a simulation.
 * @param {object} input - everything the model needs.
 * @param {string} input.question - the question or situation to answer.
 * @param {string} [input.context] - preceding conversation, if any.
 * @param {string} [input.brief] - Rendered style brief.
 * @param {string[]} [input.samples] - Verbatim samples of this person.
 * @param {number} [input.candidates] - how many candidates to request.
 * @param {number} [input.maxChars] - per-candidate character budget.
 * @param {'zh' | 'en'} [input.language] - prompt language.
 * @returns {{ system: string, user: string }} the request halves.
 * @throws when no question was supplied.
 */
export function buildSimulationRequest(input = {}) {
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (question === '') throw new Error('buildSimulationRequest needs a non-empty question to simulate an answer to.')

  const language = input.language === 'en' ? 'en' : 'zh'
  const candidates = Number.isFinite(input.candidates) ? Math.max(1, Math.trunc(input.candidates)) : 2
  const maxChars = Number.isFinite(input.maxChars) ? Math.max(20, Math.trunc(input.maxChars)) : 300
  const headings = HEADINGS[language]
  const samples = Array.isArray(input.samples) ? input.samples.filter(sample => typeof sample === 'string' && sample.trim() !== '') : []
  const context = typeof input.context === 'string' ? input.context.trim() : ''

  const lines = [headings.question, question, '']
  if (context !== '') lines.push(headings.context, context, '')
  lines.push(headings.profile, typeof input.brief === 'string' && input.brief !== '' ? input.brief : '-', '')
  if (samples.length > 0) {
    lines.push(headings.samples)
    samples.forEach((sample, index) => lines.push(`${index + 1}. ${sample}`))
    lines.push('')
  }
  lines.push(headings.rules, ...requirementLines(language, candidates, maxChars))

  return { system: SYSTEM[language], user: lines.join('\n') }
}
