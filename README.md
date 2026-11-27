# dsh-user-simulator · 对话模拟

> Draft what *you* would say, before you have to say it.

A DeepSeek Harness plugin that adds two Agent tools, and runs **only when you
ask for them**:

- `simulate_user_reply` — learns how **you** answer (sentence length, tone,
  punctuation, the phrases you reach for) from the messages you actually typed,
  then drafts one to three candidate replies in your voice for one specific
  question.
- `user_style_profile` — a read-only report of the habits it has measured, for
  when you want to see what it learned.

The plugin adds no background work: no listeners, no scheduled tasks, no
accumulation between turns, and nothing output unless you ask. It is a drafting
instrument with no parameter and no code path that sends, submits or publishes
anything on your behalf.

---

## Why

- **Audition a hard message.** See how your own reply would land before you
  send it: terse, hedged, or blunt.
- **Test a prompt against a realistic user.** Check whether an agent's question
  is answerable by someone who writes like you, not like a spec document.
- **Break writer's block.** Get two or three shapes of the same answer you can
  edit into the real one.
- **Spot your own habits.** The style brief shows the numbers behind the
  candidates: how often you ask questions, how long your messages run, which
  phrases you repeat.

## Install

```bash
# from npm, once published
dsh plugin --profile <profile> add dsh-user-simulator

# from a local checkout
dsh plugin --profile <profile> add link:<absolute path to this directory>
```

Restart or let the host reload, then the tool is available to the agent. No
credentials, no build step, no runtime dependencies.

## The tool

### `simulate_user_reply`

| Parameter | Type | Default | Meaning |
|---|---|---|---|
| `question` | string (**required**) | — | The question, or the situation, you would be answering. |
| `context` | string | `""` | What was said before, to fix the register and stance. |
| `samples` | string[] | `[]` | Verbatim lines of yours, for when the history is still thin. |
| `candidates` | integer 1–3 | `2` | How many candidate replies to produce. |
| `max_chars` | integer 40–2000 | `300` | Rough character budget per candidate. |
| `use_history` | boolean | `true` | Set `false` to build the profile from `samples` only. |

There is deliberately **no** `send`, `submit`, `post` or `target` parameter.

### Result

```jsonc
{
  "simulated": true,
  "disclaimer": "这只是根据你过去的表达方式推断出的模拟回答，不是你的真实发言，也不会被自动发送。",
  "question": "这个插件你打算怎么发给别人用？",
  "candidates": [
    { "text": "还没想好。要么直接发个文件夹给人解压，要么打包成 zip 挂到 GitHub 上。你觉得哪种方便？",
      "rationale": "贴合画像中 50% 短句、20% 疑问句收尾的习惯。" }
  ],
  "confidence": "medium",
  "evidence": { "messages": 10, "characters": 2348, "sessions": 2, "samples": 0 },
  "style": { "avgChars": 41, "questionRatio": 0.2, "topPhrases": ["这个我觉得", "先跑一下"] },
  "model": { "provider": "deepseek-account", "model": "deepseek-flash" }
}
```

`confidence` is capped by the evidence: fewer than 8 messages can never report
higher than `low`, fewer than 30 never higher than `medium`, no matter what the
model claims. Below 8 messages the tool also asks for **one** candidate instead
of several variations of a guess, and says so in `note`.

### `user_style_profile`

Takes no arguments. Reports the statistics behind the simulation — message and
character counts, length buckets, question/exclamation/emoji rates, formatting
rates, CJK ratio, repeated phrases, hedging and politeness vocabulary — and
nothing else. It never calls a model, never echoes your own sentences, and
returns `insufficient` instead of inventing numbers when there is no evidence.

## How "sounds like you" works

1. **Evidence.** The tool reads `user/message` events whose source is the user's
   own typing from the current session. If that is thin (fewer than 8
   messages), it also reads the three most recent other sessions, each capped at
   12 000 characters and taking the newest messages first — one long unrelated
   session cannot drown out how you talk now. Delegated subagent sessions are
   skipped entirely, and only turns that arrived over the client transport
   count, so an agent's own task prompt can never masquerade as your wording.
2. **Profile.** A deterministic offline pass measures message and character
   counts, length buckets, question and exclamation ratios, emoji rate,
   list/code/multi-paragraph rates, CJK ratio, hedging and politeness
   vocabulary, and the longest repeated phrases. Nothing is written to disk;
   nothing is inferred by a model. Terminal output you paste in — a shell
   prompt, an `npm error` line, a stack frame — is skipped before measuring,
   and the skipped count is reported in `evidence.degraded`. The filter never
   looks at message length or language, so a long English sentence you wrote
   yourself still counts.
3. **Language.** The reply language follows the *current* conversation, not the
   whole corpus, so one old English session cannot turn a Chinese answer into
   English.
4. **Generation.** The session's own provider and model are reused through the
   registration-bound `prepareCall(...).stream(...)` path.
5. **Parsing.** The reply is read tolerantly: fenced blocks and surrounding
   prose are stripped, bare-string candidates are accepted, and a model that
   ignores the format degrades to a single candidate instead of failing.

## Safety

- Nothing runs unasked: the plugin registers no listeners, schedules nothing and
  accumulates nothing between calls, so it cannot speak for you — or about you —
  unless a tool is explicitly invoked.
- Every reply result carries a `disclaimer`; the rendered transcript repeats it.
- The profile report is read-only and statistics-only: it never echoes your own
  sentences back.
- No parameter, no branch and no exported helper transmits anything. The caller
  decides what to do with the candidates.
- Injected harness text — reminders, hook output, notices — is explicitly *not*
  treated as the user's own words. The filter is an allow-list on
  `source.kind === "user"`, not a deny-list.
- The tool reports `insufficient: true` rather than inventing a style when there
  is no evidence at all.

## Configuration

Every tunable has a default in code. Override only what you care about in your
own `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-user-simulator
      name: dsh-user-simulator
      config:
        candidates: 3
        maxChars: 200
        maxOtherSessions: 2
        maxCharsPerSession: 8000
        maxMessageChars: 8000
        maxEvidenceMessages: 300
        maxEvidenceChars: 32000
        timeoutMs: 45000
```

## Limitations

- It imitates **register**, not **knowledge**. It will not know a fact you never
  typed, and it may get your opinion on a new topic wrong. Treat candidates as
  drafts, never as quotes.
- Thin evidence produces generic text; the `confidence` field and the `note` say
  so rather than hiding it.
- Sessions whose logs cannot be read degrade to the current session only, and the
  result records why in `evidence.degraded`.
- It reads only `user/message` events. Harness notices are ignored by design, so
  a deployment that records genuine user turns under a different source kind
  would report thin evidence.

## Development

```bash
npm test          # 67 unit tests, one process, zero dependencies
```

The suite runs through `test/run.js` rather than `node --test test/` so it does
not need piped child-process stdio, which the Windows sandbox refuses.

## License

MIT. See [LICENSE](./LICENSE).
