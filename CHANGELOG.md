# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] — 2026-11-27

Pasted terminal output no longer pollutes the style profile.

### Added

- `looksLikePaste()` and a `dropPasted` option on the turn reader: a message that
  carries a console fingerprint (a shell prompt, an `npm error`/`notice` line, a
  stack frame, a caret underline, an ANSI escape, a timestamp prefix) is skipped
  when measuring the user's writing, and the skipped count is reported in
  `evidence.degraded` and `note`.

### Changed

- Filtering is deliberately conservative: it never uses message length or
  language, because a long English sentence is still the user's own writing.
- The unit suite was rebuilt after the working copy lost its `test/` directory to
  an external deletion; it now carries 67 consolidated tests that cover every
  behaviour from 0.1.0 and 0.2.0 plus the paste filter.

## [0.2.0] — 2026-11-27

Both tools now run only when the user asks for them; nothing observes the
conversation in the background and nothing is output unprompted.

### Added

- `user_style_profile`, a read-only tool that reports the measured answer habits
  (message and character counts, length buckets, question/exclamation ratios,
  emoji rate, formatting rates, CJK ratio, repeated phrases, hedging and
  politeness vocabulary). It takes no arguments, never calls a model, never
  echoes the user's own sentences, and returns `insufficient` rather than
  inventing numbers when there is no evidence.
- A shared evidence collector used by both tools, so the reply tool and the
  profile report can never disagree about whose turns were counted.

### Changed

- `simulate_user_reply` now opens its description with the rule that it is used
  only when the user explicitly asks for a reply in their own voice, and never
  otherwise.
- The plugin registers two tools; installing it still adds no background work,
  no listeners and no output of its own.

## [0.1.0] — 2026-11-22

First release.

### Added

- Host plugin `dsh-user-simulator` (display name「对话模拟」) that registers the
  Agent tool `simulate_user_reply`.
- Deterministic style fingerprint over the user's own messages: message and
  character counts, length buckets, question and exclamation ratios, emoji rate,
  code/list/multi-paragraph rates, CJK ratio, hedging and politeness vocabulary,
  and the longest repeated phrases.
- Evidence collection from the current session, falling back to the three most
  recent other sessions when the current one is thin, under global message and
  character budgets plus a per-session cap, with every truncation and every
  unreadable session reported back to the caller in `evidence.degraded`.
- Reply language follows the *current* conversation rather than the whole
  corpus, so one long session in another language cannot flip the answer.
- Evidence is restricted to `user/message` events whose source is the user's own
  typing; harness notices, hook output and injected context are excluded by an
  allow-list, not a deny-list. Delegated subagent sessions are skipped and only
  client-transported turns count, so a subagent's task prompt cannot be learned
  as the user's voice.
- Reply generation through the session's own provider and model, via the
  registration-bound `prepareCall(...).stream(...)` path with a public
  `llm.stream` fallback.
- One to three candidate replies, each with a rationale, plus a confidence
  level capped by how much evidence actually existed. Below the evidence floor
  the tool asks for a single candidate instead of several variations of a guess.
- A per-message character cap, so one pasted file cannot consume the whole
  evidence budget; the count of capped messages is reported back to the caller.
- Tolerant reply parsing: fenced blocks, surrounding prose, bare-string
  candidates, and a single-candidate degradation when the model ignores the
  format — labelled as a structural parse failure in that candidate's rationale.
- Simulation guard: every result carries a disclaimer, including the
  insufficient-evidence and cancelled branches, and the tool has no parameter or
  code path that sends, submits or publishes anything.
- Bilingual `locale/en.json` and `locale/zh.json` display metadata, an original
  SVG icon, and a zero-dependency runtime.
- 82 unit tests covering the style analyser, prompt assembly, reply parsing,
  history reading, and the tool contract, including a source-level check that no
  runtime module can reach a network, process or filesystem API.
