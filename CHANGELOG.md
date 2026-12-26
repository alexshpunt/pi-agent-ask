# Unreleased

- Answer `ask_user` questions in the side panel of Circus, next to their full context. An agent can also ask in the text of its answer with a `question` block; Circus tells Pi, Codex and Claude Code how. The answer reaches the agent while it works, waits or sleeps. When the form is off in the settings of Circus, `ask_user` tells the agent at once to ask by hand.
- Mirror `ask_user` questions, blocking and background, into the local Plannotator Inbox when it is turned on; the first answer, from the Inbox or the terminal, wins and closes the other.
- Keep cards and drafts across reload, recover pending questions after restart, and withdraw cards for closed or sleeping agents.
- The mirror currently requires Linux process identity, including on WSL; it stays off when it cannot verify process liveness.

# [2.2.2](https://github.com/alexshpunt/pi-agent-ask/compare/v2.2.1...v2.2.2) (2026-12-04)

- Select and copy text in a background question without moving focus out of the message editor. A normal click still focuses the question.

# [2.2.1](https://github.com/alexshpunt/pi-agent-ask/compare/v2.2.0...v2.2.1) (2026-11-25)

- When an `ask_user` question arrives while Stereo View settings or another Pi dialog has keyboard focus, the question waits. Press `Esc` to close the dialog, then answer the question. `Esc` still cancels an untouched question when the form itself has focus.

# [2.2.0](https://github.com/alexshpunt/pi-agent-ask/compare/v2.1.0...v2.2.0) (2026-11-23)

- Keep question forms inside the screen however much text they hold. A very long context, prompt, note, custom answer or Review screen no longer pushes the form off the terminal.
- Show a question's context in its own word-wrapped pane that keeps tables, code and diagrams aligned. `PgUp`/`PgDn` and the mouse wheel scroll it, its borders say how many rows are hidden, and a thumb marks the position. When the pane cannot move further, the same keys scroll the whole form.
- Adapt the layout to the screen width. On a wide terminal an open note gets its own column beside the context, and the context narrows to make room. On a narrower one the note sits below the context. Editors stop widening at a readable line length, and rows scrolled out of an editor are announced (`↑ 7 more lines`).
- Stop `PgUp`/`PgDn` in a question form from scrolling the fullscreen conversation behind it.

See [Long content and scrolling](https://github.com/alexshpunt/pi-agent-ask/blob/v2.2.0/docs/contract.md#long-content-and-scrolling).

# [2.1.0](https://github.com/alexshpunt/pi-agent-ask/compare/v2.0.4...v2.1.0) (2026-11-22)

- Let extensions queue their own background forms with `pi-agent-ask:enqueue`. These forms use the same validation, context-file loading, session history, and recovery as `ask_user` background forms.
- Emit `pi-agent-ask:answered` before a background form's answer reaches the agent. The owning extension can call `deliverQuietly()` to include the answer in the next turn without starting or extending a run.

See [Background forms for other extensions](https://github.com/alexshpunt/pi-agent-ask/blob/v2.1.0/docs/remote-events.md#background-forms-for-other-extensions) for the event contract.

# [2.0.4](https://github.com/alexshpunt/pi-agent-ask/compare/v2.0.3...v2.0.4) (2026-11-15)

- Show foreground, background and recovered question forms one at a time, in request order, so concurrent forms cannot block keyboard input.
- Preserve drafts and queue order when deferring or reopening forms, including while a form is loading. Discard stale recovery callbacks after switching session branches.
- Keep question and answer schemas compatible with TypeBox when using Pi 1.5.

# [2.0.3](https://github.com/alexshpunt/pi-agent-ask/compare/v2.0.2...v2.0.3) (2026-11-07)

- Add separate text comments to Submit and Cancel on Review. A commented foreground cancellation returns the cancellation and its explanation to the agent; an uncommented cancellation keeps the existing behavior.
- Identify submitted answers with their question IDs and full prompts. Deliver unconsumed background answers when the agent settles or becomes idle, without treating cancellation as approval.

# [2.0.2](https://github.com/alexshpunt/pi-agent-ask/compare/v2.0.1...v2.0.2) (2026-11-01)

- Report open questions and explicit answer waits to the Herdr desktop app through Pi's negotiated OSC 7501 transport. Older hosts keep the legacy integration.
- Keep the waiting status across background work and queue handoffs; release it when no visible form or explicit wait needs input.
- Restore the correct status after compaction succeeds, fails, or is cancelled. Status coordination with other extensions remains best effort.

Thanks to @mmainz for the Herdr desktop integration (#22).

# [2.0.1](https://github.com/alexshpunt/pi-agent-ask/compare/v2.0.0...v2.0.1) (2026-11-01)

- Show a compact count of questions in unfinished background forms, even when the panel is hidden. The indicator explains how to reopen the queue.
- Avoid delivering a background answer again when session replacement removes queue records but keeps the answer in the transcript.

# [2.0.0](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.11...v2.0.0) (2026-10-24)

### Breaking changes

- Replace option `preview`, option `previewFile` and the `preview` question type with one optional question `context`: text, or the absolute path of a UTF-8 text file whose contents are shown. Older calls and saved forms convert to `context` on load.
- Remove the Elaborate action and the `mode`, `elaboration` and `continuation` result fields. Review offers Submit and Cancel; external UIs no longer send `mode`.
- Return compact answers as `structuredContent`: values, labels, custom text, notes and images per question, plus cancellation, skipped questions and errors. Full results stay in `details`.
- Remove the bundled `ask-user` skill and all system-prompt guidance. Tool descriptions say when each tool applies; calling details live in schema fields; situational guidance appears in results.
- Disable the history tools by default. Enable them with `behaviour.historyTools`; recording stays on.
- Remove the question `required` flag, which had no effect. Older payloads with it still validate.

### Changes

- Deliver notes and images on unselected options with submitted answers.
- Show saved option notes and custom text on every row of a question with context.
- Mark the session blocked in Herdr while a background question panel is visible, and clear the mark when the panel is hidden.
- Explain in the README why to use the extension.

# [1.2.11](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.10...v1.2.11) (2026-10-23)

- Focus each newly shown question panel automatically, including queued and recovered forms, while preserving the ordinary input draft.
- Make the first click on an unfocused panel restore focus without choosing an answer, changing tabs, or arming review confirmation. Later clicks act normally.
- Keep deliberately hidden queues hidden until reopened.

# [1.2.10](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.9...v1.2.10) (2026-10-23)

- Keep background questions beside normal input without taking focus. Use `Alt+Q` or the mouse to switch between answering and writing.
- Defer and reopen the queue without losing drafts, skip individual questions, and release an active answer wait without cancelling pending questions. Requests remain FIFO.
- Add opt-in background-only mode through `/ask-mode`, globally or per trusted project. All questions queue asynchronously, and the agent has no wait tool.
- Cancel background forms without aborting unrelated agent work. Foreground cancellation still interrupts its own operation.
- Mark Herdr blocked only for actual foreground questions and explicit answer waits, not pending background questions alone.
- Advance after Enter on saved or newly entered multi-select custom answers while preserving choices. Space and numeric toggles remain unchanged.

# [1.2.9](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.8...v1.2.9) (2026-10-21)

- Keep background answer cards at the Ask calls that queued them, including calls nested inside another tool.
- Show a brief confirmation in `wait_for_answers` instead of repeating full answer cards. Complete answers, notes and images still reach the agent exactly once.
- Preserve saved answer cards independently of answer consumption across supported reload, resume and branch-navigation flows. Compatible split views keep late answers searchable without duplicating them in Conversation.
- Add regression coverage for direct and nested ownership, automatic and waited delivery, saved-session lifecycle, images and Herdr queue status.

# [1.2.8](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.7...v1.2.8) (2026-10-09)

- Paste clipboard images into custom answers, question notes, and option notes, with or without text.
- Show attachment counts and remove the last image with `Ctrl+Alt+D`.
- Deliver images in normal answers, background answers, waits, and clarification requests.
- Keep images in session history and Markdown exports after reload or resume.
- Report empty or unavailable image clipboards without clearing drafts, and exclude images from cancelled forms.

# [1.2.7](https://github.com/alexshpunt/pi-agent-ask/compare/v1.2.6...v1.2.7) (2026-10-09)

- Add the puzzled robot artwork, package gallery image, and social preview.
- Give README a short WTF pitch and add package discovery keywords.
- Rename the package and repository to `pi-agent-ask`, focused on agent-issued questions.
- Remove `/answer`, `/answer:again`, `/ask:replay`, and model-based question extraction.
- Use `extensions/pi-agent-ask.json` for settings and `pi-agent-ask:*` for integration events. Old settings files and event names are not reused.
- Rewrite README to explain the tool, its supported features, and differences from upstream.

# [1.2.6](https://github.com/alexshpunt/pi-ask/compare/v1.2.5...v1.2.6) (2026-10-09)

- Keep background questions visible after reload without losing answers, notes, or typed drafts.
- Save question history in the active session branch and add tools to read and export it.
- Let connected external UIs answer foreground questions in RPC and headless sessions.

# [1.2.5](https://github.com/alexshpunt/pi-ask/compare/v1.2.4...v1.2.5) (2026-10-03)

- Include full questions and question IDs in background answers so the agent can match each reply.
- Show accepted background answers in questionnaire Review style, without internal IDs or buttons.
- Prevent idle background answers from being delivered twice.

# [1.2.4](https://github.com/alexshpunt/pi-ask/compare/v1.2.3...v1.2.4) (2026-10-03)

- Stop the current agent operation when a user cancels a foreground or background form.
- Report open background forms as blocked in Herdr without pausing independent agent work.
- Keep background cancellations from starting a new agent turn.

# [1.2.3](https://github.com/alexshpunt/pi-ask/compare/v1.2.2...v1.2.3) (2026-10-03)

- Queue forms with `ask_user` and `background: true` while the agent continues independent work.
- Add `wait_for_answers` to wait for remaining answers without a built-in timeout or duplicate delivery.
- Restore the active branch's queue after reload or resume and explain safe background work in agent guidelines.
- Avoid starting a new agent turn while the current run is still active.

# [1.2.2](https://github.com/alexshpunt/pi-ask/compare/v1.2.1...v1.2.2) (2026-10-02)

- Load local UTF-8 text files into option previews with `previewFile`.
- Return structured answers, cancellation, and validation errors to Codemode instead of text summaries.
- Update the development SDK to Pi 1.0.0. Structured results require Pi 1.0.0 or newer.

# [1.2.1](https://github.com/alexshpunt/pi-ask/compare/v1.2.0...v1.2.1) (2026-10-02)

- Publish the Herdr support fork as `@alexshpunt/pi-ask`.
- Report interactive question waits as blocked in Herdr and clear them when the form closes. Thanks to maudelv for the fix.
- Keep upstream tool, settings, and remote event names unchanged.

# [1.2.0](https://github.com/eko24ive/pi-ask/compare/v1.1.0...v1.2.0) (2026-08-16)


### Bug Fixes

* align ask_user payload validation ([852e625](https://github.com/eko24ive/pi-ask/commit/852e625d86fdaac27e3774c5a8101abd4345700a))
* restore pending asks after resume ([4de596a](https://github.com/eko24ive/pi-ask/commit/4de596ae540088663e94690c20d85c29c7f02d20))
* surface unanswered ask_user questions ([ce230db](https://github.com/eko24ive/pi-ask/commit/ce230db275cb36685598997287801570ae538781))


### Features

* mark recommended ask options ([bd5f452](https://github.com/eko24ive/pi-ask/commit/bd5f4520a356c643eef5d3da2ac76bf56b9d46b4))
* use tool calls for answer extraction ([0145055](https://github.com/eko24ive/pi-ask/commit/0145055445eaca53531dd8c460379dddebd66534))

# [1.1.0](https://github.com/eko24ive/pi-ask/compare/v1.0.2...v1.1.0) (2026-06-22)


### Bug Fixes

* refresh pi dependency compatibility ([d6db94a](https://github.com/eko24ive/pi-ask/commit/d6db94a39d37fda632d53147592af8f53aa50e4b))


### Features

* add remote ask event contract ([69e8bab](https://github.com/eko24ive/pi-ask/commit/69e8bab6efbc0394aecb9ce416eea27da755a5df)), closes [#6](https://github.com/eko24ive/pi-ask/issues/6)

## [1.0.2](https://github.com/eko24ive/pi-ask/compare/v1.0.1...v1.0.2) (2026-05-31)


### Bug Fixes

* avoid destructive ask config writes ([fa89c15](https://github.com/eko24ive/pi-ask/commit/fa89c1551a509690dee767165124450aac322c58))

## [1.0.1](https://github.com/eko24ive/pi-ask/compare/v1.0.0...v1.0.1) (2026-05-22)


### Bug Fixes

* avoid config docs supply-chain false positive ([5d12c2f](https://github.com/eko24ive/pi-ask/commit/5d12c2fb8da82ca538999be65f58595c8aa54dde))
* clarify ask_user prompt guidelines ([4afbe62](https://github.com/eko24ive/pi-ask/commit/4afbe62a42c80b13b8c77112a25cc68ab18ea3fa))

# [1.0.0](https://github.com/eko24ive/pi-ask/compare/v0.9.0...v1.0.0) (2026-05-22)


* feat!: migrate to latest pi packages ([a987406](https://github.com/eko24ive/pi-ask/commit/a9874062a50d4073a5379667620e1f2e457148a2))


### BREAKING CHANGES

* pi dependencies moved from @mariozechner/* to @earendil-works/*.

Consumers must use the latest pi package scope.

# [0.9.0](https://github.com/eko24ive/pi-ask/compare/v0.8.1...v0.9.0) (2026-05-06)


### Bug Fixes

* remove footer navigation hints ([45d8302](https://github.com/eko24ive/pi-ask/commit/45d8302e0a2e1527f0129bbb53fec38927a722ac))


### Features

* add ask notifications ([43cee4c](https://github.com/eko24ive/pi-ask/commit/43cee4c0f0cbbaf9673b67ca300ff5b05117819c))
* add context-aware ask keymaps ([808b62c](https://github.com/eko24ive/pi-ask/commit/808b62cc77ee23093f2f672679ada1c34ec1a978))
* add guarded config reset ([b218b8b](https://github.com/eko24ive/pi-ask/commit/b218b8b1889b163e5bd21fcb5083250921404a02))
* add question type presentation controls ([f1a0a5d](https://github.com/eko24ive/pi-ask/commit/f1a0a5d5e5eb3591b90200921e88660517830dec))

## [0.8.1](https://github.com/eko24ive/pi-ask/compare/v0.8.0...v0.8.1) (2026-05-03)


### Bug Fixes

* multi-select custom answer toggling ([780aac2](https://github.com/eko24ive/pi-ask/commit/780aac24cf58e144a8ab3ba6a29a75cf6fbf2656))
* refine ask tool context typing ([cbabd44](https://github.com/eko24ive/pi-ask/commit/cbabd44acc0fadd4959602e8aa73c1c106856aad))

# [0.8.0](https://github.com/eko24ive/pi-ask/compare/v0.7.0...v0.8.0) (2026-05-02)


### Bug Fixes

* rename settings modal title ([4feeec9](https://github.com/eko24ive/pi-ask/commit/4feeec9f0f535b4a129c8ce5d0f310f1365c6010))


### Features

* add answer extraction replay commands ([5b70eca](https://github.com/eko24ive/pi-ask/commit/5b70eca306e15335e0a24754280c1ea6d9787bbf))
* **config:** add migration framework ([288caf4](https://github.com/eko24ive/pi-ask/commit/288caf49de4a78e35845187f736b9685f732c5cc))

# [0.7.0](https://github.com/eko24ive/pi-ask/compare/v0.6.1...v0.7.0) (2026-04-29)


### Bug Fixes

* **package:** declare bundled skills in pi manifest ([3c26bfa](https://github.com/eko24ive/pi-ask/commit/3c26bfa7c995fd4fb22d391db784ceaf76594e4c))
* pass custom answers through elaborate output ([85962d9](https://github.com/eko24ive/pi-ask/commit/85962d985d7a8064093f8643f4706d8d98888050))


### Features

* add ask settings modal shell ([5c0d896](https://github.com/eko24ive/pi-ask/commit/5c0d8964fba099e85472c42ab442bd5b86480de1))
* add config-backed ask keymaps ([e8a36b7](https://github.com/eko24ive/pi-ask/commit/e8a36b72eff4f43f8d3944846dbe58bb605210a9))
* add dirty-dismiss and footer hint settings ([18120e8](https://github.com/eko24ive/pi-ask/commit/18120e880119cff23e2fdc2cf49cdf3fbb512829))
* add review shortcut confirmation setting ([67891d1](https://github.com/eko24ive/pi-ask/commit/67891d147f4bde4bb84edc1e8eca4d91786c1056))
* bootstrap ask config on first use ([2bf85b3](https://github.com/eko24ive/pi-ask/commit/2bf85b3f6f19a71972df8b989ccc6670397c4e38))
* **ui:** add ask keymap help modal ([c9930b4](https://github.com/eko24ive/pi-ask/commit/c9930b494f89320498db9b9828415f331605c3ff))

## [0.6.1](https://github.com/eko24ive/pi-ask/compare/v0.6.0...v0.6.1) (2026-04-27)


### Bug Fixes

* remove automatic lefthook install ([4f1c598](https://github.com/eko24ive/pi-ask/commit/4f1c59818137cbcd335d5153c835e3f420aab575))

# [0.6.0](https://github.com/eko24ive/pi-ask/compare/v0.5.1...v0.6.0) (2026-04-25)


### Bug Fixes

* **ui:** tighten ask layout rendering ([3515098](https://github.com/eko24ive/pi-ask/commit/351509838cd14ad251ca4b152c0bb4577c9d7b79))


### Features

* **ui:** improve narrow-screen tab and footer rendering ([1ce7210](https://github.com/eko24ive/pi-ask/commit/1ce721094c21faf6180098a7244b6f2abd13623e))
* **ui:** split submit tab into actions and review ([b59c967](https://github.com/eko24ive/pi-ask/commit/b59c967d985a6f62dc32da3b4f2c5767d01608a9))
* **ui:** support custom answers in preview questions ([7cca5eb](https://github.com/eko24ive/pi-ask/commit/7cca5eb54d1964d19ce17ebb45507f1939960b8b))

## [0.5.1](https://github.com/eko24ive/pi-ask/compare/v0.5.0...v0.5.1) (2026-04-25)


### Bug Fixes

* **skills:** align bundled skill name with folder ([005151f](https://github.com/eko24ive/pi-ask/commit/005151f79ba562c08e0fe9b5bccf59e964c02a32))

# [0.5.0](https://github.com/eko24ive/pi-ask/compare/v0.4.0...v0.5.0) (2026-04-24)


### Features

* add submit screen number hotkeys ([c10c61f](https://github.com/eko24ive/pi-ask/commit/c10c61f1ebb061dab1daf7404089ce6b57c8917c))
* **skill:** add ask-user decision gate profile ([6d9cb5b](https://github.com/eko24ive/pi-ask/commit/6d9cb5b7bfde54c7522f8e8321046161af296dad))

# [0.4.0](https://github.com/eko24ive/pi-ask/compare/v0.3.0...v0.4.0) (2026-04-24)


### Features

* improve ask flow elaboration and validation ([b7c7301](https://github.com/eko24ive/pi-ask/commit/b7c7301f974c81eb82070810304a9267f62d7699))

# [0.3.0](https://github.com/eko24ive/pi-ask/compare/v0.2.0...v0.3.0) (2026-04-23)


### Bug Fixes

* allow empty editor navigation shortcuts ([5d7ccc8](https://github.com/eko24ive/pi-ask/commit/5d7ccc8ce2e45c70a36932f048a90419dcb59304))


### Features

* harden ask tool validation and fallback ([050e880](https://github.com/eko24ive/pi-ask/commit/050e8800cdcd97be635bb95d9500a309d207f7f8))

# [0.2.0](https://github.com/eko24ive/pi-ask/compare/v0.1.1...v0.2.0) (2026-04-19)


### Bug Fixes

* improve custom input editor rendering ([bc92712](https://github.com/eko24ive/pi-ask/commit/bc9271205335bb9e610f8cd0c6e86bea5ce22f4b))
* keep arrow keys and tab inside editor mode ([cdea90b](https://github.com/eko24ive/pi-ask/commit/cdea90bbfe726f4edca131513cf96e81a5307782))
* polish ask note spacing and styling ([e0e2b04](https://github.com/eko24ive/pi-ask/commit/e0e2b046883b9d07745a6178c49cfef25e771424))
* preserve multi-select choices with custom answers ([8d8e7b6](https://github.com/eko24ive/pi-ask/commit/8d8e7b67c97e796de0e44b8935960a8d39b55360))


### Features

* refine ask submit screen layout ([d5ca38e](https://github.com/eko24ive/pi-ask/commit/d5ca38e621f701af466a9b67005708ebd176bbf0))
* sharpen ask_user tool guidance ([4a131f7](https://github.com/eko24ive/pi-ask/commit/4a131f7752f17f2f91fd6669e45a74888240d86e))
* simplify ask UI copy and note shortcuts ([9ab368a](https://github.com/eko24ive/pi-ask/commit/9ab368ad6bebdf26d8a4be7de71ac415eea06285))
* support @ file autocomplete in ask editor ([0386239](https://github.com/eko24ive/pi-ask/commit/0386239f5e4165281b40db540d129d86c8af63d4))
* support ctrl+c dismissal in ask flow ([fcd1f1b](https://github.com/eko24ive/pi-ask/commit/fcd1f1bce5120af07c7d6499591295e4bccf6a55))

## [0.1.1](https://github.com/eko24ive/pi-ask/compare/v0.1.0...v0.1.1) (2026-04-19)


### Bug Fixes

* relax toolchain pinning for release workflow ([549c2c2](https://github.com/eko24ive/pi-ask/commit/549c2c26f04f5c2d6b7b3f6487a7a72303f998bb))
* remove toolchain pinning from repo ([5b10568](https://github.com/eko24ive/pi-ask/commit/5b105683c35dc02df1e1e0fc6132a46283c25d1b))
* specify pnpm version in workflows ([08e053f](https://github.com/eko24ive/pi-ask/commit/08e053f095ed5ccc68a367f03c07a30b31683b3c))

# [0.1.0](https://github.com/eko24ive/pi-ask/compare/v0.0.0...v0.1.0) (2026-04-19)


### Bug Fixes

* skip git hooks during release commits ([32c2ae7](https://github.com/eko24ive/pi-ask/commit/32c2ae785c16ab2482f9f2a09d19c8eeed8cae8e))
* update release tooling for trusted publishing ([85f4ec5](https://github.com/eko24ive/pi-ask/commit/85f4ec5128ba4554412e3409d9f353fb66981f35))


### Features

* bootstrap first public release ([552959f](https://github.com/eko24ive/pi-ask/commit/552959f7ad3b40a9f3f8443d301a2c6f2340477d))

# Changelog

All notable changes to this project will be documented in this file.

The format is driven by semantic-release.
