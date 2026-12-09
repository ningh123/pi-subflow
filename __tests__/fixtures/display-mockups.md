# pi-subflow: terminal display design

This fixture specifies every terminal surface of the extension and is the contract for `tui/`.
Every mockup is real output. `__tests__/display-doc.test.ts` renders each block from the records of
`__tests__/fixtures/display-fixture.ts` through the components of `tui/`, with the dark `Theme` of pi and the keybindings of
pi as a user without a keybindings file has them, at the columns stated above the block; it strips the escape codes and the
trailing padding and fails when the block differs, as it fails on a mockup without a label or on a line wider than its
columns. Colors are in the tables, not in the mockups. One fixture is used everywhere: the run `修复 checkout 失败的测试`,
five phases, one loop, seen 3m 12s after its start.

## 1. Goals and principles

- **Progress at a glance.** Every surface answers in one look: which run, how far, what happens now, what waits, how long.
- **History stays still.** Tool rows and transcript cards are records of one moment and never update; only the live panel and
  the monitor move.
- **Compact by default.** One line per tool result, two per card, four for the folded live panel; detail sits behind
  `app.tools.expand` or in `/workflow`. The live panel of the one run is the exception: its live steps are what it is for, so
  it opens expanded and folds to the four lines behind `ctrl+o`, the key that expands a tool result.
- **The user approves a plan, not a promise.** Before a run starts the dialog lists every phase, the command set, the model,
  the tools, MCP, the budgets, and every warning; Enter cannot start it while part of that list is out of view.
- **The grid holds.** Nothing is wider than the terminal; strings are measured with `visibleWidth` and clipped with
  `truncateToWidth(text, width, "…")`, never sliced by `String.length`.
- **Theme tokens only.** One set of foreground tokens serves the dark and the light theme: no `theme.appearance` branch, no raw color.
- **Stable geometry.** Inside a width tier each screen keeps a fixed line count and a run's block in the live panel keeps its
  size, so the editor dock moves only when a run starts, settles, or stops fitting — or when the user folds the panel on
  purpose.
- **A settled run leaves the dock.** The live panel holds active runs only. The moment a run settles it leaves the panel and
  its card enters the transcript, so nothing finished stays above the editor.
- **The panel shows, the monitor acts.** A pi widget takes no key (pi 1.6.0), so the live panel only displays; its form
  follows `ctrl+o`, the key pi expands a tool result with, and `/subflow widget expanded on|off` sets it on its own. A run is
  selected, steered, paused, and resumed in `/workflow`.
- **Model-authored text is untrusted.** Phase names, instructions, activities, log messages, and questions are stripped of
  escapes and control characters and collapsed to one line before a renderer sees them; so is everything else a run, its
  script, or its subagents can write — report items, artifact titles, preset values, hole annotations, and the name of an error.

## 2. Visual language

### Glyphs

Widths were measured with `visibleWidth` from pi-tui 1.6.0; the class is the East Asian Width in pi-tui's own table. Menlo
and SF Mono are the default monospace fonts of macOS terminals; "no" means the terminal substitutes a fallback font in place.

| Glyph | Code | pi-tui | Class | In font | Used for (color) |
| --- | --- | --- | --- | --- | --- |
| `◉` | U+25C9 | 1 | neutral | yes / no | active phase, running run or step (`accent`) |
| `○` | U+25CB | 1 | ambiguous | yes / yes | pending phase, queued step (`dim`) |
| `✓` `✗` | U+2713, U+2717 | 1 | neutral | yes / yes | done, completed (`success`); failed, errored (`error`); a replayed, cached, or cancelled step uses the same glyph `muted` |
| `!` `›` | ASCII, U+203A | 1 | narrow, neutral | yes / yes | stopped (`warning`, or `muted` when the user or the model asked for it); superseded (`muted`) |
| `║` | U+2551 | 1 | ambiguous | yes / yes | paused run, ask, or agent (`accent`) |
| `…` | U+2026 | 1 | ambiguous | yes / yes | waiting for provider (`warning`); also the truncation mark |
| `?` `+` | ASCII | 1 | narrow | yes / yes | waiting for your answer, waiting for hole fill (`warning`) |
| `↺` | U+21BA | 1 | neutral | yes / no | loop back-edge (`muted`) |
| `→` | U+2192 | 1 | ambiguous | yes / yes | edge to the next phase (`dim`) |
| `▸` | U+25B8 | 1 | neutral | yes / no | selected row or option (`accent`) |
| `↑` `↓` `·` | U+2191, U+2193, U+00B7 | 1 | ambiguous | yes / yes | token flow `↑in ↓out` and hint arrows (`dim`); separator between facts (`dim`) |
| `─` `┌` `├` `└` `│` | U+2500, U+250C, U+251C, U+2514, U+2502 | 1 | ambiguous | yes / yes | screen rules (`border`), graph rail (`borderMuted`) |

An ambiguous glyph takes two columns in a terminal set to treat ambiguous characters as wide. Each one is already drawn by
pi's own interface (editor border, dialog rules, `✓ ✗`, footer arrows, the `◉ ○` of the session selector), so this extension
adds no alignment risk beyond the host's; everything else is neutral. Measured and rejected: `●` U+25CF and `◐` U+25D0
(ambiguous, and not drawn by pi's shipped code); `⟳` U+27F3 and `⏸` U+23F8 (neutral, but in neither font); `⏳` U+23F3 and
any sequence with `U+FE0F` (pi-tui measures 2). A CJK character measures 2 (`汇` → 2) and is never cut in half:
`truncateToWidth("修复剩余失败 tail", 12, "…")` returns 11 columns, `修复剩余失…`, leaving a column empty rather than
splitting `败`.

### Colors

Both built-in themes define every token with a lightness tuned to their appearance, so light and dark need nothing else.

| Token | Carries |
| --- | --- |
| `accent` | `◉`, the word `Workflow` or `Delegation` a run's header opens with, the active phase name, the selected row and its label, the tab in focus, the tool action, report tags, `primary` |
| `success`, `error` | `✓` of done phases, steps, and runs; `✗`, failed and errored names, error messages, `N failed` |
| `warning` | `…` `?` `+`, `waiting`, `!` for a stop nobody asked for, dialog warnings, the stop confirmation, `N lines below` |
| `text` | run names, agent names, values, commands, questions, prompts |
| `muted` | facts, labels, paths, finished names in a compact graph, `↺` and its targets, `›`, replayed / cached / cancelled steps |
| `dim` | `○`, `→`, separators, hints, pending names, `—` for a value a step does not have; a mid gray on the light theme, so never the only carrier of a fact |
| `toolTitle`, `toolOutput` | the bold tool name of a call row; the one-line result of the control tools |
| `border`, `borderMuted` | screen rules; graph rail and script gutter. Backgrounds: `toolPendingBg`, `toolSuccessBg`, `toolErrorBg` for tool rows, applied by the host `Box`; cards have none |

### Spacing and padding

- One column of left padding in the live panel, the dialog, the monitor, and the cards, as in pi's dialogs and its own
  messages; tool rows get the host `outputPad` from the surrounding `Box`.
- Two spaces between columns, three between packed items, ` · ` between facts, two spaces of indent for detail lines under
  a card or a tool row header. A screen is framed by a `─` rule top and bottom with an `accent` bold title, like pi's
  dialogs; numbers are right-aligned and nothing is centered, so values do not jitter.
- Durations have the shape of pi's tool timer in whole seconds: `4s`, `42s`, `3m 12s`, `1h 02m`. pi prints a tenth
  below a minute (`4.2s`), which a panel redrawn once a second cannot honor, and seconds beside an hour (`1h 02m 30s`),
  which a dense panel does not need. Every duration in the mockups below comes out of the components in this shape. Token
  counts its footer (`999`, `9.9k`, `123k`, `1.2M`), money is
  `$0.42` with a third decimal below one cent. Prose wraps with `wrapTextWithAnsi`; the last call of every renderer is
  `truncateToWidth(line, width, "…")`.

## 3. Confirmation dialog

`workflow` with `action: "create"` shows it after the script compiles and before anything runs. It is an inline
`ctx.ui.custom` component and takes the editor slot exactly like pi's own dialogs: rules, title, one option per line, a hint
line built from `keyHint`. Below: 120 columns.
<!-- render: dialog-120 -->
```text
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Run workflow: 修复 checkout 失败的测试
 draft …s/ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts

 ┌ ○ 调研每个改动文件                 asks 6 · commands 1
 ├ ○ 实现修复                         asks 3 · commands 1
 ├ ○ Check that the tests still pass  commands 1
 ├ ○ 修复剩余失败                     asks 4
 │ ↺ Check that the tests still pass
 └ ○ 汇总并产出最终报告               asks 1

 Will run    4 subagents · 14 asks · 3 commands
 Commands    npm test
             npx tsc --noEmit
             git status --porcelain
 Concurrency 8 asks at a time
 Tools       read, bash, edit, write, grep, find, ls · MCP off
 Agents      reviewer (project), writer (user)
 Budgets     30m timeout · tool calls unlimited · $2.00 max cost
 Model       zai-coding-cn/glm-5.3 · high
 Warning     the loop Check that the tests still pass → 修复剩余失败 has no fixed bound; only the budgets stop it

 ▸ Approve and start
   Reject
   View script

 ↑↓ navigate  enter select  escape/ctrl+c reject  ctrl+o script
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
```
The row of the model is one of the facts, the last of the settings of the run, and it is the one the marker reaches from the
options: one press up from `Approve and start` marks it, and confirm on it opens the picker of models. The picker is a screen of
its own within the dialog: it shows what there is to pick and none of the options, and its window takes the lines they had, so the
title and the hints stay where they were. Below: the picker on a terminal of 16 rows, where the dialog is 14.
<!-- render: dialog-models-120 -->
```text
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Run workflow: 修复 checkout 失败的测试
 Model for every subagent
 Every subagent runs on the model you pick, whatever the script and the definitions name.

   Thinking  high
 ▸ Keep zai-coding-cn/glm-5.3
   anthropic/claude-sonnet-4-5
   openai/gpt-5
   acme/fast


 ↑↓ navigate  type filter  enter pick  escape/ctrl+c back
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
```
Layout rules:

- Top to bottom: rule, title `Run workflow: <name>`, the source line (`draft` or `script` with the path, `saved` with the
  workflow name; a path keeps its tail), the vertical phase graph in planned form (every phase `○`, totals only), a blank
  line, the facts — the settings of the run among them, closed by the row of the model — a blank line, three options, a blank
  line, hints, rule. A picker of models keeps the rule, the title, the blank line, the hints, and the rule, and shows no options.
- Facts have a 12-column label column in `muted`; values are `text`, the warning is `warning`, and a value wraps under itself;
  below 48 columns the label goes inline (`Will run: 4 subagents · …`). The command set is never folded: one line per distinct
  `world.run` command. A limit a subagent has reads `200 tool calls per ask` or `10m per ask`; with none the line reads
  `tool calls unlimited`. A run without any limit shows `Budgets  none` in `warning`. After `Tools`, a run that reads agent
  definitions has `Agents  reviewer (project), implementer (user)`, one for each with the scope it was read with, in the order
  the script names them; a run that reads none has no `Agents` line. `Tools` ends with `MCP on` or `MCP off`. After the
  budgets, `Models` has one line per model the script or a definition names, `openai/gpt-5 · named by the script` or
  `anthropic/claude-sonnet-4-5 · named by the definition reviewer`, ending in `overridden` where the user picked a model for
  every subagent; a script that names none has no `Models` fact. `Thinking` has one line per definition that names a level,
  `max · named by the definition reviewer`, ending in `overridden` under a pick; no definition naming one, no line. The `Model`
  row closes the facts, so that everything that names a model or a level is read before it says what the run runs on, and it
  stands with the concurrency, the tools, and the budgets as one of the settings of the run:
  `Model       zai-coding-cn/glm-5.3 · high` — the model of the session as `the model of the session`, the model the user
  picked once they picked one, and the level the run uses as the model in effect supports it (`· high` left out where nothing
  names one). It is a fact like the others and the one row of them the marker stands on: marked, the glyph takes the place of
  the padding, the label gives up a space of its own to it so that the value keeps its column, and the whole row is `accent`,
  like an option — `▸ Model      zai-coding-cn/glm-5.3 · high`. The marked row has the lines of the row unmarked, so the summary
  keeps its height wherever the marker stands; inline, below 48 columns, the label has no space to give and the marker pushes
  the row one column right, the line clipped to the width.
- The height is the summary's own height, clamped to `[14, rows - 2]`, and never changes while the dialog is open. When the
  body does not fit it scrolls as one block: `↓ 6 more` marks the cut, the hints start with `6 lines below` in `warning`,
  Enter is described as `show the rest`, and when the hints still do not fit the descriptions go
  (`6 lines below  ↑↓/enter/escape/ctrl+o`). As the marker arrives on the row of the model, and as a picker closes on it,
  the window shows that row wherever the body was scrolled to — down to it as its last line, up to it as its first — and
  Enter is described there as `change model`.

| Action | Keys |
| --- | --- |
| Approve | `tui.select.confirm` on `Approve and start`, the row the dialog opens on, one press below the row of the model. While the summary is clipped the first press scrolls to the end; only a press with everything seen starts the run |
| Reject | `tui.select.cancel` (escape or `ctrl+c`), or `tui.select.confirm` on `Reject`; the tool returns `status: "rejected"` and the row reads `! Rejected · nothing ran` |
| Script view | `app.tools.expand` (`ctrl+o`), or `tui.select.confirm` on `View script`: the body becomes the script — the source is model-authored, so its escape sequences go before `highlightCode(text, "typescript")` highlights it behind a `│` gutter, at the same height; `tui.select.confirm` returns to the summary |
| Change model | `tui.select.up` from `Approve and start` reaches the `Model` row, the last of the facts, which the window shows wherever the body was scrolled to; `tui.select.confirm` on it opens the picker: the models the session offers (`ctx.scopedModels`, else the registry), as `provider/model`, behind `Keep <what the run names>`. The picker shows its rows and none of the options — a screen of its own within the dialog, on the rows the options had. Its first row is `Thinking  <level>`, which stays whatever the filter leaves; every other key types a filter: the second line becomes `Filter  <text>` and the list narrows to the models that match, best match first, with `Keep` gone until the filter is cleared. `tui.select.confirm` on a model picks it and returns to the summary on the row of the model, marked, which then says what every subagent runs on; `tui.editor.deleteCharBackward` takes a character off the filter, and `tui.select.cancel` clears the filter or, with none, returns the same way with nothing changed. The model is kept by the run as `modelOverride`, above what a script, a definition, and `subagentModel` name |
| Change thinking | `tui.select.confirm` on `Thinking  <level>` opens `Thinking for every subagent · <model>`: `default` first, which keeps what the definitions and the session name, then the levels the model in effect supports, as pi decides them. `tui.select.confirm` picks and returns to the picker, `tui.select.cancel` returns to the picker with nothing changed, and the row of the model says the level beside the model once the summary is back. The pick is kept as `thinkingOverride`, as it was chosen; a model that does not support it runs at the nearest level it does, as pi clamps every level, and the view says `max is not a level of openai/gpt-5 · runs at high` |
| Move, scroll | `tui.select.up` and `tui.select.down` move the marker, from the options up onto the row of the model and no further; `tui.select.pageUp` and `tui.select.pageDown` scroll the body or the script as anywhere else, so with the marker on the row of the model the row may leave the window, until the marker arrives on it again or a picker closes on it. The script view shows no row of the model: there the marker stops on `Approve and start`, and the key of the script view, pressed on the row of the model, takes the marker down to it |

No single letter approves: the dialog can open while the user is typing, and a stray key must not start a run. Only the two pickers take a letter, and it types into their filter.

## 4. Live panel

`ctx.ui.setWidget("pi-subflow", factory)` above the editor, with a component factory so it re-measures on resize and theme
change. pi 1.6.0 gives a widget no key and cuts a string-array widget at ten lines, so the panel is a component that only
displays and bounds its own height. Its folded form is the glance: four lines from 96 columns, three from 40, two below
that. The single run opens expanded, one line per live item; `ctrl+o`, the key pi expands a tool result with, folds it to the
glance and opens it again. pi reserves that key for itself, so the extension registers none and reads the state instead, and
`/subflow widget expanded on|off` sets the form of the panel on its own. The key is named before `/workflow` on the last line —
from 96 columns folded, which is the form with a totals line, and from 80 expanded — as the tool rows name the key that
expands them.

With one active run the folded panel is four lines from 96 columns, three from 40, two below that, never changing inside a
tier. Below: 120, 80, and 60 columns.
<!-- render: one-run-120 -->
```text
 Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2
 ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout
 commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00                                                    ctrl+o expand · /workflow
```
<!-- render: one-run-80 -->
```text
 Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2
 ✓ 调研每个… → ✓ 实现修复 → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…
 ◉ fixer · bash npm test -- coupon   +3 more          $0.42 of $2.00 · /workflow
```
<!-- render: one-run-60 -->
```text
 Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5
 ✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 ◉ fixer · bash npm test -- coupon   +3 more       /workflow
```
- Line 1, the header: the word of the run's kind in `accent`, `Workflow` — `Delegation` for a run that started from tasks
  without a script — then the bold name, then segments that fit in turn: what the run waits for (`waiting for provider ·
  retry in <time>`, the time left until the waiting step's next attempt, `waiting for your answer · reply in chat`, or
  `waiting for hole fill · fill in chat`), elapsed, `phases done/total`, `asks done/total`, `round N` (only when a phase
  repeats). A paused run reads `paused` in `accent` before its elapsed time, which stands still.
  No glyph stands in front of the word, so the line reads the same in every frame; what a run does now is spelled out here
  and on the lines below it. A line too narrow for all of it gives up the hint of a waiting state first, then the word,
  which leaves the name where the glyph of a run used to stand: what the run waits for and the time it has been going stay.
  A run without a name keeps the word, which is all it has.
- Line 2 is the phase graph on one line (section 7). Line 3 is what runs now: live steps, oldest first,
  `◉ agent · activity · elapsed`; what does not fit becomes `+2: writer, scout` or `+3 more`, and a pending question always
  comes first.
- Line 4 holds the totals with `ctrl+o expand` and `/workflow` right-aligned. Below 96 columns `/workflow` (with the
  cost from 80 columns) shares line 3 and the totals go, and with them the key: the folded panel names no key under 96
  columns. Below 40 the graph line goes and `phases d/t` moves into the header.

Expanded — the form the one run opens in — the panel keeps the header and the graph and gives every waiting question, hole,
live step, and queued step a line of its own, then the newest three log lines, oldest first, and the totals with
`ctrl+o fold` from 80 columns. It takes no more lines than its bound, and the items that do not fit are counted on the
line before the totals as `+N more`. Below: the run of the mockup, expanded at 120 columns.
<!-- render: one-run-expanded -->
```text
 Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · asks 11/14 · round 2
 ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 ◉ fixer · bash npm test -- coupon · 1m 04s · ↑12k ↓3.1k
 ◉ reviewer · read src/checkout.ts · 42s · ↑8.2k ↓900
 ◉ writer · edit docs/changelog.md · 31s · ↑5.1k ↓1.6k
 ◉ scout · grep 'retryCount <' src · 18s · ↑4.8k ↓400
 ○ fixer · queued · Verify the retry path keeps the old 3-attempt limit
 · npm test exited 1: 3 failing (coupon, retry, lock)
 · round 2: 1 failing (coupon)
 · writer: session reused from ask #8
 commands 3/3 · ↑1.2M ↓86k · $0.42 of $2.00                                                      ctrl+o fold · /workflow
```
- A live step reads as its name, then its status, then its metrics: `◉ agent · status · elapsed · ↑in ↓out`. The status is
  the command or tool call it runs, or — while it calls no tool — the tail of what it thinks or writes, `thinking · …` or
  `writing · …`. The status takes what the name and the metrics leave and is clipped there, so the elapsed time and the tokens
  of a step always show. A paused step keeps `║` and reads `paused`, a step the provider sent away reads
  `waiting for provider`, and a step that waits for a slot is listed under them as `○ agent · queued · instructions`.
- The glyph of a live step pulses through `◉ ◍ ◎ ◍` while it works: the engine asks for a frame of the pulse every 150 ms,
  and stops as soon as no glyph would move — every step paused, waiting, queued, or done, and every run settled, paused, or
  waiting for the user or the provider. The header of a run holds a word and no glyph, so between the seconds only the glyphs
  of the live steps move; the elapsed times move by the second.

A run that waits keeps its header and says what it waits for; `retry in` is the time left until the step the provider sent away
is asked again. Below: one run that waits for the provider, for an answer, and for the fill of a hole, at 120 columns.
<!-- render: one-run-waiting -->
```text
 Workflow 修复 checkout 失败的测试 · waiting for provider · retry in 12s · 3m 12s · phases 3/5 · asks 11/14 · round 2
 Workflow 修复 checkout 失败的测试 · waiting for your answer · reply in chat · 3m 12s · phases 3/5 · asks 11/14
 Workflow 修复 checkout 失败的测试 · waiting for hole fill · fill in chat · 3m 12s · phases 3/5 · asks 11/14 · round 2
```

With several active runs every active run (running, paused, or waiting) keeps its whole block of a header, the phase graph,
and a now-line, in the order the runs started, and one totals line closes the panel: `3N + 1` lines for `N` runs. Below: three
runs at 120 columns. The migration started before the documentation did (1m 03s against 48s), so its block comes first,
although the documentation is the run that waits for the user.
<!-- render: three-runs-120 -->
```text
 Workflow 修复 checkout 失败的测试 · 3m 12s · phases 3/5 · ↑1.2M ↓86k · $0.42 · asks 11/14 · round 2
 ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 ◉ fixer · bash npm test -- coupon · 1m 04s   ◉ reviewer · read src/checkout.ts · 42s   +2: writer, scout
 Workflow 迁移配置到新格式 · 1m 03s · phases 1/3 · ↑40k ↓5.0k · $0.11 · asks 5/14
 ✓ 导出旧配置 → ◉ 迁移配置到新格式 ↺ → ○ 校验结果
 ◉ migrator · edit config/schema.json · 31s   ║ validator · paused · 12s
 Workflow 补充 API 文档 · waiting for your answer · 48s · phases 1/3 · ↑9.1k ↓1.2k · $0.03 · asks 1/6
 ✓ 读现有文档 → ◉ 更新 README 与 docs/ → ○ 校对链接
 ? docs-writer asks: README 里的重试次数要改成 5 吗，还是等配置迁移完成？
 3 running · ↑1.3M ↓92k · $0.56                                                                                /workflow
```
- A block is the single-run form with its own now-line in place of the totals: live steps oldest first, a pending question
  first (a waiting question as `? <agent> asks: <question>`, a waiting hole as `+ hole <name>: <prompt>`), and a
  paused ask as `║ agent · paused · elapsed`. A paused run reads `Workflow <name> · paused · elapsed` and has no
  live step.
- The header of a block takes its segments in this order as they fit: the waiting state (without its hint, be it `reply in
  chat`, `fill in chat`, or `retry in <time>`), elapsed, `phases done/total`, `↑in ↓out`, `$cost`, `asks done/total`,
  `round N`. The totals line sums every active run and
  keeps `/workflow` right-aligned; below 80 columns it keeps the cost only. A block header shows `↑in ↓out` from 96 columns and `$cost` from 80, and its
  now-line follows the tiers of the single run.
- The panel bounds its own height to a third of the terminal rows, at least 10 lines and at most 25: with the default
  `maxActiveRuns` of 8 all eight blocks fit from 75 rows. A pi widget cannot scroll and takes no key, so when the blocks
  do not fit the panel cannot offer the rest by itself. The first line then reads `+N more runs · /workflow`, the panel
  keeps whole blocks, the runs that wait for the user first and then the most recently active; the blocks that stay keep their start order, and `/workflow` lists
  every active run. A block is never cut, and up to three active runs always fit.
  The panel therefore guarantees every run that waits for the user and the most recently active ones, not every active
  run at any terminal size.
- The panel appears when the first run of the workspace starts. A run that settles leaves it in the same update that appends
  its card to the transcript (section 6) and never lingers; a superseded run leaves at once. The panel is removed with
  `setWidget("pi-subflow", undefined)` when the last active run leaves.
- While no step is live, the now-line shows the newest log line (`last npm test exited 1: …`), else `N queued · waiting
  for a slot`, else `between phases`.
- It redraws at most four times a second on data and once a second on the clock (section 8). `/workflow widget off` or
  `widget: false` removes the panel entirely, with no folded form left; a run that then needs the user sets the footer
  status instead.

The live panel and the monitor together are the answer to several runs at once: the panel shows every active run with its
usage, the monitor is where one is selected, inspected, and controlled, and a subagent's live transcript is a section of the
monitor. There is no separate fleet screen and no per-subagent inspector.

## 5. `/workflow` monitor

`/workflow` without arguments opens an inline `ctx.ui.custom` component with the frame of the dialog: a run list, a run
detail, and a transcript view. Its height is the tallest section plus the frame, clamped to `[14, rows - 2]`, so switching
sections never moves the footer.

Level 1, the run list: the runs of this workspace, those still going first in the order they started (a run that waits
included), then the ones that settled, newest first, and the ones another run superseded last. Columns drop from the right as
the terminal narrows (`cost`, then `asks`). A waiting run reads `? waiting` in `warning`; a paused one `║ paused` in
`accent`. Below: 120 columns.
<!-- render: monitor-list-120 -->
```text
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Workflow runs · this workspace                                                                    3 running · 3 settled

      status      name                                                                     phases   asks  elapsed   cost
 ▸ ◉  running     修复 checkout 失败的测试                                                    3/5  11/14   3m 12s  $0.42
   ◉  running     迁移配置到新格式                                                            1/3   5/14   1m 03s  $0.11
   ?  waiting     补充 API 文档                                                               1/3    1/6      48s  $0.03
   ✓  completed   Review each changed file                                                    4/4    9/9   2m 48s  $0.31
   ✗  errored     重构登录模块                                                                1/4    4/9   1m 40s  $0.12
   !  stopped     清理调试输出                                                                0/3    0/6      12s  $0.00
   ›  superseded  fix-checkout                                                                0/5   2/14      40s  $0.01

 ↑↓ select  enter open  s stop  p pause  r resume  w panel  ? help  escape/ctrl+c close
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
```
Level 2, the run detail, below at 120 columns and 30 rows, the smallest terminal that keeps the graph vertical. The header
shows the run, its id, state, elapsed, and `busy/max slots`; a run that waits for the user names what it waits for where
this one is `running`. The second line adds the draft, model, asks, usage, cost with its limit, and the time left. Each fact
comes while it fits, and the path of the draft is what gives up its columns first, so that it never costs a fact: it takes
the columns the facts leave, its tail kept and at most 41 of them, and is left out where they leave it less than `draft …`.
With a model id as long as the one of the fixture, that is what 120 columns come to: every fact is shown, down to the time
left, and the path is cut. The window holds twelve rows of the section and `↓ 9 more`; below 30 rows the graph folds to its
one-line form and the frame loses its blank line. When the run has worktree subagents, one line follows the agents table:
`worktrees  <agent> → <path> (<branch>) · …`, in `muted`.
<!-- render: monitor-detail-steps-120 -->
```text
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 ? 修复 checkout 失败的测试 · wf-4c1a9b7e2d30 · waiting for your answer · 3m 12s                               4/8 slots
 draft …ix-checkout-7f3a.workflow.ts · model zai-coding-cn/glm-5.3 · asks 11/14 · ↑1.2M ↓86k · $0.42 of $2.00 · 27m left

 ┌ ✓ 调研每个改动文件                 asks 6/6 · commands 1/1
 ├ ✓ 实现修复                         asks 3/3 · commands 1/1
 ├ ✓ Check that the tests still pass  commands 1/1 · 3 rounds
 ├ ◉ 修复剩余失败                     asks 2/4 · 1 failed · 2 rounds
 │ ↺ Check that the tests still pass
 └ ○ 汇总并产出最终报告               asks 0/1
 1 steps (19)   2 log (4)   3 items (4)   4 artifacts (2)   5 inbox (2)
      agent     phase         step                                     state    activity               time       tokens
 ▸ ◉  fixer     修复剩余失败  Make the coupon test pass without touc…  running  bash npm test -- c…  1m 04s   ↑12k ↓3.1k
   ◉  reviewer  修复剩余失败  Review the retry path in src/checkout.…  running  read src/checkout.…     42s   ↑8.2k ↓900
   ◉  writer    修复剩余失败  Draft the changelog entry for the fix    running  edit docs/changelo…     31s  ↑5.1k ↓1.6k
   ◉  scout     修复剩余失败  Find other tests that depend on the re…  running  grep 'retryCount <…     18s   ↑4.8k ↓400
   ○  fixer     修复剩余失败  Verify the retry path keeps the old 3-…  queued                             —            —
   ✗  fixer     修复剩余失败  BudgetExceeded: 200 tool calls without…  failed                           12s  ↑9.3k ↓2.2k
   ✓  run       Check that …  npm test                                 done                          1m 36s            —
   ✓  scout     调研每个改…   调研 src/checkout.ts 的改动              done                             58s   ↑30k ↓4.1k
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
 ↓ 9 more

 ↑↓ scroll  ←→ section  1-5 jump  enter transcript  s stop  p pause  m steer  escape/ctrl+c back
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
```
The writer of the run of the fixture works in a worktree. Below: the end of its table, with the marker on the last step.
<!-- render: monitor-detail-worktrees-120 -->
```text
      agent     phase         step                                     state    activity               time       tokens
 ↑ 9 above
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  scout     调研每个改…   Task of scout                            done                               —            —
   ✓  run       调研每个改…   npm test                                 done                               —            —
   ✓  fixer     实现修复      Task of fixer                            done                               —            —
   ✓  fixer     实现修复      Task of fixer                            done                               —            —
   ✓  fixer     实现修复      Task of fixer                            done                               —            —
   ✓  run       实现修复      npx tsc --noEmit                         done                               —            —
 ▸ ✓  scout     修复剩余失败  Task of scout                            done                               —   ↑30k ↓4.1k
 worktrees  writer → worktrees/n-writer-3e4f5a6b (wf/wf-4c1a9b7e2d30/n-writer-3e4f5a6b)
```
The five sections, switched with `←` `→` or `1`–`5`; a tab counts the entries of its section, so `steps` counts every step
of the run and `items` every reported item:

1. **steps**: the table above. Live steps first, oldest running first; finished steps follow, newest first. Columns drop in
   this order as the width shrinks: `state`, `tokens`, `time`, `activity`.
2. **log**: `HH:MM:SS  phase  message`, newest last, following the tail.
3. **items**: reported items as `tag  phase  item` (JSON flattened to `key: value; …`), then a tile block per `metrics`
   artifact (a row of labels in `muted`, the values in `text` below) and a table per `table` artifact. A `chart` with one
   category axis and one numeric series is drawn as bars, a column per category, inside the section's width; any other
   chart and every `board` is drawn as its values, `key: value` per line under the item they belong to (a card of a board
   by its title and its status first), so nothing is hidden behind a kind the terminal cannot draw.
4. **artifacts**: `kind  title  primary` with the path right-aligned.
5. **inbox**: open questions and holes in the layout of the cards in section 6, each with its id. The tab count is `warning`
   while the section is not empty, and the section opens by itself when a question or a hole arrives.

The run of that detail reports an item for one preset, its `metrics`. Below: the items section of the run once it reported an
item for every kind of preset it declared, at 120 columns and 30 rows, from the top of the section to its end. The window
holds twelve rows, so a frame overlaps the one before: the reported items with the tiles, the chart a page down and a line
up, then the table and the board at the end.
<!-- render: monitor-items-presets-120 -->
```text
 1 steps (19)   2 log (4)   3 items (8)   4 artifacts (5)   5 inbox (0)
 [a-2]  修复剩余失败  reviewed: 4; blockers: 0
 [a-3]  修复剩余失败  test: coupon; seconds: 84
 [a-3]  修复剩余失败  test: retry; seconds: 36
 [a-3]  修复剩余失败  test: lock; seconds: 132
 [a-4]  修复剩余失败  round: 1; failing: 3; seconds: 96
 [a-4]  修复剩余失败  round: 2; failing: 1; seconds: 41
 [a-5]  修复剩余失败  id: F-1; title: Make the coupon test pass; state: doing; agent: fixer
 [a-5]  修复剩余失败  id: F-2; title: Release the lock after a retry; state: todo; agent: reviewer
 review-metrics
   Reviewed   Blockers
   4          0
 fix-time
 ↓ 17 more

 ↑ 11 above
 fix-time
 132 ┤                                                                                              █
     ┤                                                                                              █
     ┤                  ▄                                                                           █
 66  ┤                  █                                                                           █
     ┤                  █                                     ▄                                     █
     ┤                  █                                     █                                     █
 0   ┼                  ┬                                     ┬                                     ┬
                     coupon                                retry                                lock
 test-rounds
   Round  Failing  Seconds
 ↓ 7 more

 ↑ 17 above
     ┤                  █                                     █                                     █
 0   ┼                  ┬                                     ┬                                     ┬
                     coupon                                retry                                lock
 test-rounds
   Round  Failing  Seconds
   1      3        96
   2      1        41
 fixes
   Make the coupon test pass · doing
     Agent: fixer
   Release the lock after a retry · todo
     Agent: reviewer
```

Below: what the items, artifacts, and inbox sections fill their window with, and the transcript of the fixer, the agent of the
step selected in the detail above, at 120 columns and 30 rows, with the frame left out. The run is the one of that detail:
the fixer has asked and a hole of the script waits for its fill, so its inbox holds both. The log section is left out because
its times are those of the clock of the machine.
<!-- render: monitor-sections-120 -->
```text
 [change]  实现修复      src/checkout.ts:12 +12 lines
 [risk]    修复剩余失败  src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml
 [risk]    修复剩余失败  src/checkout.ts:52 retry path does not release the lock
 [a-2]     修复剩余失败  reviewed: 4; blockers: 0
 review-metrics
   Reviewed   Blockers
   4          0

      kind      title                                                                       primary                 path
      markdown  最终报告.md                                                                 primary  reports/最终报告.md
      metrics   review-metrics                                                                    —                    —

 ▸ ? fixer asks · 修复 checkout 失败的测试 · q-8f2c1a
     Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?
   + hole pickFixStrategy · 修复 checkout 失败的测试 · hole-3d9a1b7c
     (fix: Fix, failures: TestFailure[]) => Promise<void>
     Decide which failing test to fix next and fix it.

 transcript · fixer · 9 messages
 user        Make the coupon test pass without touching the retry path
 assistant   I'll read the test and the checkout code first.
 toolCall    → read src/checkout.test.ts
 toolResult  export const coupon = () => { retry(3); };
 assistant   The test expects three attempts and the code reads the count from config, so I'll align the test.
 toolCall    → edit src/checkout.test.ts
 toolResult  ok
 assistant   Running the coupon test now.
 toolCall    → bash npm test -- coupon
```

| Level | Action | Keys |
| --- | --- | --- |
| List | Move, open | `tui.select.up`, `tui.select.down`, `tui.select.pageUp`, `tui.select.pageDown`; `tui.select.confirm` opens the run |
| List | Stop, resume | `s`, then `y` (any other key cancels a `warning` line reading `stop <name>? y to confirm, any other key cancels`); `r` resumes a `paused` run in place and a `stopped` one by replaying its journal, and is refused for an errored one |
| List, detail | Pause | `p`: on the list it pauses the run; in the detail with a running step selected it pauses that agent's ask . `p` on what is paused resumes it |
| Both | Panel, help | `w` toggles the live panel, the same state as `/workflow widget on` and `off`; `?` replaces the body with this table, and `?` or `tui.select.cancel` restores it |
| Both | Close, back | `tui.select.cancel`: from a transcript to the section, from the detail to the list, from the list out |
| Detail, transcript | Move, scroll | the four selection keys, in the section shown |
| Detail | Switch section | `←` and `→`, or `1`–`5`; raw keys checked with `matchesKey(data, Key.left)`, because the editor ids for them mean cursor movement |
| Detail | Transcript of the selected step's agent | `t`, or `tui.select.confirm` on a step |
| Detail | Draft a reply to the selected inbox item | `tui.select.confirm` |
| Detail | Steer the selected step's agent | `m`: closes the monitor and fills the editor with `Steer <agent> in <run name>: `, so the message reaches the run through the main agent and its `workflow_steer` call, like a drafted reply |

The transcript view replaces the section with the last messages of one subagent's session (`workflow_run transcript`): one
line per message, the role in a ten-column `muted` column, tool calls as `→ name args…` in `dim`, tool results in
`toolOutput` cut to one line, user and assistant text in `text`. The draft reply closes the monitor and fills the editor
through `ctx.ui.setEditorText` (`Reply to q-8f2c1a (fixer asks: …): `, or `Fill hole-3d9a1b7c at <draft path>:27: `), so the
reply reaches the run through the main agent and its `workflow_reply` call, like a reply typed in chat.

Fullscreen and regular mode show the same component in the editor slot, transcript above and footer below. In fullscreen the
component sets `capturesViewportInput = true`, so `pageUp` and `pageDown` scroll the section instead of the transcript, and
mouse works: the wheel scrolls the section, a click selects a row or a tab. In regular mode the terminal owns mouse and
scrollback, and every action has a key.

## 6. Chat transcript cards

A card is an entry: `pi.appendEntry("pi-subflow-card", data)` puts it into the transcript where it happened and
`pi.registerEntryRenderer("pi-subflow-card", …)` draws it. A card never enters the model's context, is not pinned to the bottom
of the screen, and stays after the live panel is gone. The model is woken separately by a custom message
(`customType: "pi-subflow-notify"`, `display: false`), for which no renderer is registered: it draws nothing .

**`workflow` call row and result.** The host wraps both slots in its tool `Box`: a blank line, a padded blank line, the
lines below with one column of padding, and another padded blank line. The background is `toolPendingBg` while the
confirmation is open (only the call row exists then), then `toolSuccessBg`, or `toolErrorBg` for a compile error. Below: the
row approved, collapsed and expanded, at 120 columns with the padding of the `Box` counted.
<!-- render: cards-workflow-start -->
```text
 workflow create name="修复 checkout 失败的测试"
 ✓ Run started · 5 phases · 14 asks · 4 subagents (ctrl+o to expand)

 workflow create name="修复 checkout 失败的测试"
 ✓ Run started · 5 phases · 14 asks · 4 subagents
   ○ 调研每个改动文件 → ○ 实现修复 → ○ Check that the tests still pass → ○ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
   concurrency 8 · zai-coding-cn/glm-5.3 · thinking high · MCP off · budgets 30m · tool calls unlimited · $2.00
   draft …ning/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts
```
The call row is the `toolTitle` bold name, the action in `accent`, and up to two identifying arguments in `muted`; an
inline script is `script 412 chars`. The result is one line, `Run started` in `text` and the counts in `muted`, ending with
`context.keyHint("app.tools.expand", "to expand")`. Expanded adds the planned graph, concurrency, model, thinking level, MCP, budgets,
and the draft path. A script that does not compile reads `✗ 2 diagnostics · nothing ran`, plus `line:column  message` lines when
expanded. The row records the start and never follows the run.

**Settled card.** Appended in the same update that takes the run out of the live panel, for every run that settles but
one, and the exception is deliberate: a settle that a tool call of this turn is waiting for (`workflow_run wait`, a
blocking delegation). Its tool row is the record, in the transcript at the same place and saying the same thing, so a
card under it would repeat it; what that run produced stays in `/workflow`. `data.kind` is `settled` and carries the
status. Top to bottom, at 120 columns: completed and collapsed, completed and expanded, errored, stopped. The graph of a
settled card marks a phase that leads back with ` ↺`, as the graph of a run does: its data carries the edges of each phase.
<!-- render: cards-settled -->
```text
 ✓ Workflow completed · 修复 checkout 失败的测试 · 4m 02s · 14 asks · $0.61
   4 reported · 2 artifacts · 最终报告.md (ctrl+o to expand)

 ✓ Workflow completed · 修复 checkout 失败的测试 · 4m 02s · 14 asks · $0.61
   4 reported · 2 artifacts · 最终报告.md
   ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ✓ 修复剩余失败 ↺ → ✓ 汇总并产出最终报告
   last reports
     [change] 实现修复 src/checkout.ts:12 +12 lines
     [risk] 修复剩余失败 src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml
     [risk] 修复剩余失败 src/checkout.ts:52 retry path does not release the lock
     [a-2] 修复剩余失败 reviewed: 4; blockers: 0
   artifacts 最终报告.md (primary) (markdown) · review-metrics (metrics)
   return {"reviewed":4,"blockers":0,"report":"最终报告.md"}

 ✗ Workflow errored · 修复 checkout 失败的测试 · AgentFailed at L18:C9
   fixer: 200 tool calls without a final answer (ask #11)

 ! Workflow stopped · 修复 checkout 失败的测试 · budget · 9m 41s · asks 6/14
   max cost $2.00 reached
```
**Question card and hole card.** The same entry type with `data.kind: "question"` or `"hole"`, appended when the question or
the hole arrives; an answered question and a filled hole leave their card as it is. Expanded, a question adds its evidence,
its waiting time, and the tool call to make; a hole adds its bindings and the draft path with the line. Below, at 120
columns: both collapsed.
<!-- render: cards-question-hole -->
```text
 ? fixer asks · 修复 checkout 失败的测试
   Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config? (ctrl+o to expand)

 + hole pickFixStrategy · 修复 checkout 失败的测试
   (fix: Fix, failures: TestFailure[]) => Promise<void>
   Decide which failing test to fix next and fix it. (ctrl+o to expand)
```
Below: both expanded.
<!-- render: cards-question-hole-expanded -->
```text
 ? fixer asks · 修复 checkout 失败的测试
   Should the retry path keep the old 3-attempt limit, or follow the new 5-attempt config?
   evidence src/checkout.ts:88 retryCount < 3 ignores config/retry.yaml
   waiting 20s
   → workflow_reply answer question_id="q-8f2c1a"

 + hole pickFixStrategy · 修复 checkout 失败的测试
   (fix: Fix, failures: TestFailure[]) => Promise<void>
   Decide which failing test to fix next and fix it.
   bindings fix: Fix · failures: TestFailure[]
   script …/.pi/agent/subflow/projects/-Users-ning-Developer-ningh123-pi-subflow/drafts/fix-checkout-7f3a.workflow.ts:27
```

**Control tools, one line each.** A row shows only what the result's `details` carry: the result of a steer names the agent and the state, and the result of an answer names the question, not the subagent that asked it. Call: name, action, up to two arguments. Result: the outcome glyph and a `toolOutput` line; `wait` answers with the settle glyph of the run. Below: four rows at 120
columns, the padding of the `Box` counted.
<!-- render: cards-control -->
```text
 workflow_run get run_id="wf-4c1a9b7e2d30"
 ◉ running · phase 3/5 · asks 11/14 · 3m 12s · 1 question waiting

 workflow_steer agent="reviewer" message="Skip the coupon test, look at the lock leak first"
 ✓ delivered to reviewer

 workflow_reply answer question_id="q-8f2c1a"
 ✓ answer sent · q-8f2c1a

 workflow_delegate run tasks=2
 ✓ 2 tasks started in the background · wf-9b0d2e4f61aa
```
**A call pi turned away.** pi validates the arguments of a call against the schema of the tool before the tool runs, and a call
with an unknown field never reaches it: no `details` come of it, only what pi said. The row says that in `error`, and every
line of it when expanded, where a result the tool produced has its `kind` to say what to draw. The background is
`toolErrorBg`. Below: collapsed and expanded, at 120 columns.
<!-- render: cards-turned-away -->
```text
 workflow_delegate run tasks=1
 ✗ Validation failed for tool "workflow_delegate": (ctrl+o to expand)

 workflow_delegate run tasks=1
 ✗ Validation failed for tool "workflow_delegate":
   - tasks.0.system: unknown field
```
**Started card, and delegations.** A started card is appended only for a run that starts without a tool row, which already
records a start: one resumed or amended from the monitor, or started through the RPC surface.
`◉ Workflow started · <name> · 5 phases · 14 asks`. A delegation uses the same cards with `Delegation` in place of `Workflow`
and `N tasks` in place of the phase counts. Below: a run and a delegation.
<!-- render: cards-started -->
```text
 ◉ Workflow started · 修复 checkout 失败的测试 · 5 phases · 14 asks

 ◉ Delegation started · 修复 checkout 失败的测试 · 3 tasks · 14 asks
```

**Command output.** `/agent list`, `/agent show`, and `/workflow list`, `status`, and `doctor` print through
`pi.appendEntry("pi-subflow-output", { lines })` with a plain entry renderer: the lines as the command produced them, a
failing check in `error` and a warning in `warning`. Like a card, the output never enters the model's context. The doctor
prints one line per check, `✓ pi child 1.6.0` or `✗ sandbox: <reason> → <fix>`. Below: `/agent list` at 120 columns, with a
definition that cannot be used in `warning`, its line running on.
<!-- render: command-output -->
```text
scout · project · model zai-coding-cn/glm-5.3 · Reads what the changed files do and reports it, one finding per item.
fixer · project · model zai-coding-cn/glm-5.3 · Fixes the failing tests of a change and leaves what passes alone.
reviewer · user · Reviews a diff for defects, and asks before it changes a file outside the diff.
writer · project · Drafts the changelog entry and the release notes of a change.
! judge · project · /Users/ning/Developer/ningh123/pi-workflow/.pi/agents/judge.md cannot be used: version 2 is not
 supported, the latest is 1
```
## 7. Phase graph rules

**One line: `graphLine(phases, width)`.** It never wraps.

1. A node is its glyph, a space, and its name, both in the color of the state: pending `○` and the name `dim`; active `◉` and
   the name `accent`; done `✓` in `success` with the name `muted` (`text` in a detail view); failed `✗` and the name `error`;
   cached `✓` and the name `muted`.
2. Nodes are joined by ` → ` in `dim`.
3. A phase whose `successors` include an index not greater than its own gets ` ↺` in `muted` right after its name. The marker
   belongs to the node on its left; an arrow always leads to the next node on the right.
4. The first of these lines that fits `width` wins: full names; names clipped to 16 columns; to 10; to 8; runs folded (two or
   more consecutive done or cached phases become `✓N`, two or more consecutive pending phases become `○N`, every other phase
   keeps its name) with full names, then clipped to 16, 10, and 8; and last the strip, one glyph per phase and no arrows.
5. Clipping is `truncateToWidth(name, cap, "…")`, which never splits a wide character. An emoji in a name measures 2.
<!-- render: graph-line -->
```text
118: ✓ 调研每个改动文件 → ✓ 实现修复 → ✓ Check that the tests still pass → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 78: ✓ 调研每个… → ✓ 实现修复 → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…
 58: ✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告
 40: ✓3 → ◉ 修复剩余… ↺ → ○ 汇总并产…
 24: ✓✓✓◉○

118: ✓ 调研每个改动文… → ✓ 实现修复：把重… → ✓ Check that the … → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终…
 78: ✓ 调研每个… → ✓ 实现修复… → ✓ Check tha… → ◉ 修复剩余… ↺ → ○ 汇总并产…
 58: ✓3 → ◉ 修复剩余失败 ↺ → ○ 汇总并产出最终报告

118: ✓9 → ◉ 运行完整测试 → ○2
 58: ✓9 → ◉ 运行完整测试 → ○2
 24: ✓9 → ◉ 运行完整测试 → ○2
```
**Vertical: `graphRows(phases, width, { planned })`**, used by the confirmation dialog and the monitor detail; the one-line form serves the live panel, tool rows, cards, and the monitor below 30 rows.

1. One row per phase in index order: a rail, the glyph, the name, two spaces, the counts. The rail is `┌` on the first row,
   `├` in the middle, `└` on the last, and `─` for a single phase, in `borderMuted`.
2. Every edge that is not "to the next row" gets an annotation row below its source: `│ ↺ <target>` in `muted` for a
   back-edge, `│ → <target>` in `dim` for any other forward edge.
3. Counts are `asks done/total · commands done/total · N failed · N rounds` (`error` for the failures); a planned graph shows
   totals only. The name column is as wide as the widest name, capped so the counts fit. Counts are dropped before a name is
   clipped below 12 columns. A row without counts ends after its name: trailing padding is never written. Below: the run of
   the fixture at 120 columns.
<!-- render: graph-rows -->
```text
┌ ✓ 调研每个改动文件                 asks 6/6 · commands 1/1
├ ✓ 实现修复                         asks 3/3 · commands 1/1
├ ✓ Check that the tests still pass  commands 1/1 · 3 rounds
├ ◉ 修复剩余失败                     asks 2/4 · 1 failed · 2 rounds
│ ↺ Check that the tests still pass
└ ○ 汇总并产出最终报告               asks 0/1
```
## 8. Component and API plan

**View models.** One pure function each turns `RunRecord` into these. `planView` also takes the script's text, its origin, and the
settings, which is where the tools come from. Components take views and the
current time, never records, and mutate nothing.

```ts
export type RunStatus = "running" | "paused" | "completed" | "errored" | "stopped" | "superseded";
export type StopReason = "user" | "model" | "interrupted" | "provider" | "budget" | "discard";
export type Waiting = "none" | "provider" | "answer" | "hole";
/** The state of one phase as a view. It is `PhaseStatus` and not `PhaseState`, which types.ts uses for the record. */
export type PhaseStatus = "pending" | "active" | "done" | "failed" | "cached";
export type StepKind = "ask" | "run" | "glob" | "read" | "grep" | "changedFiles" | "diff" | "status" | "log";
export type StepState = "queued" | "running" | "paused" | "replayed" | "cached" | "done" | "failed" | "cancelled" | "waiting-provider" | "waiting-answer";
/** `Budget.used` against `limit`; no limit means unlimited. Units: ms, tool calls per ask, USD. `Count` is done and total. For tool calls, `used` is the largest count of one ask. */
export interface Budget { used: number; limit?: number }
export interface Count { done: number; total: number }
export interface RunView {
	id: string; name: string; status: RunStatus; stopReason?: StopReason; startedAt?: number; elapsedMs: number;
	model: string; maxConcurrency: number; source: { kind: "script" | "path" | "saved" | "delegate"; label: string };
	// model is options.subagentModel, which the engine resolves to a model id when it creates the run
	resumedFrom?: string; amendedFrom?: string;   // elapsedMs leaves out the time the run was paused, as its timeout budget does
	waiting: Waiting; retryIn?: string;   // the time left until the waiting step's retryAt error?: { name: string; message: string; location?: string };
	usage: { input: number; output: number; costUsd: number }; budgets: { timeout: Budget; toolCalls: Budget; cost: Budget };
}
/** `successors` holds phase indices; one not greater than `index` is a back-edge. */
export interface PhaseView {
	index: number; name: string; state: PhaseStatus; asks: Count; commands: Count; failed: number; rounds: number; successors: number[];
}
export interface StepView {
	id: number; kind: StepKind; phase: number; agent?: string; label: string; state: StepState; startedAt?: number;
	endedAt?: number; activity?: string; tokens?: { input: number; output: number }; error?: string;
}
export interface AgentView { name: string; definition?: string; asksDone: number; state: "idle" | "running" | "paused"; activity?: string; sessionFile?: string; worktree?: { path: string; branch: string } }
export interface LogView { at: number; phase: number; message: string }
export interface ReportView { at: number; phase: number; tag?: string; item: unknown }
export interface ArtifactView { id: string; kind: "file" | "markdown" | "chart" | "table" | "metrics" | "board"; title: string; path?: string; primary: boolean }
export interface QuestionView { id: string; agent: string; question: string; evidence: string; askedAt: number }
export interface HoleView { id: string; name: string; type: string; prompt: string; line: number; bindings: { name: string; type: string }[] }
/** One run as the monitor detail and a card see it. */
export interface RunSnapshot {
	run: RunView; phases: PhaseView[]; steps: StepView[]; agents: AgentView[]; logs: LogView[]; reports: ReportView[];
	artifacts: ArtifactView[]; questions: QuestionView[]; holes: HoleView[]; returnValue?: unknown;
}
/** What a new run will do: the confirmation dialog and the `workflow` result row read it. */
export interface PlanView {
	name: string; source: RunView["source"]; script: { text: string; path: string }; phases: PhaseView[]; agents: number;
	asks: number; commands: number; commandSet: string[]; model: string; maxConcurrency: number; tools: string[]; mcp: boolean;
	budgets: RunView["budgets"]; warnings: string[];
}
/** One row of the run list and one block of the live panel; `RunView` carries the usage and the waiting state. */
export interface RunSummary { run: RunView; phasesFinished: number; phasesTotal: number; asks: Count; primaryArtifact?: string }
```

| Surface | pi API | Consumes | Notes |
| --- | --- | --- | --- |
| Confirmation dialog | `ctx.ui.custom<"approved" \| "rejected">((tui, theme, keybindings, done) => new ConfirmDialog(plan, …))` with `blocked: { kind: "permission", message: "Start workflow run <name>?" }` | `PlanView` | Inline, no overlay, so it sits in the editor slot like pi's dialogs; RPC mode falls back to `ctx.ui.confirm(title, summary)` as `tui/confirm.ts` specifies |
| Live panel | `ctx.ui.setWidget("pi-subflow", (tui, theme) => new LivePanel(…), { placement: "aboveEditor" })`; removed with `setWidget("pi-subflow", undefined)` | `RunSummary[]`, and per run `PhaseView[]`, `StepView[]`, `LogView[]`, `QuestionView[]`, `HoleView[]` | A factory, not a string array: pi cuts arrays at ten lines and never re-measures them. The widget takes no key of its own: its form follows `ctx.ui.getToolsExpanded()`, which `ctrl+o` flips, and `/subflow widget expanded on|off` sets it on its own. It bounds its own height (section 4), and the engine asks for the frames of its pulse only while a glyph of it would move. |
| Footer status, notifications | `ctx.ui.setStatus("pi-subflow", text)` (cleared with `undefined`) while a run waits for the user and the panel is off; `ctx.ui.notify(message, type)` for start and finish when the panel is off, and always when a run starts waiting for the user | `QuestionView`, `HoleView`, `RunView` | Plain text only: the footer strips styling |
| `/workflow` monitor | `ctx.ui.custom<void>(… new MonitorView(…))` with `blocked: { kind: "question", message: "Workflow monitor" }` | `RunSummary[]`, `RunSnapshot` | `capturesViewportInput = true` |
| `workflow` tool row | `renderCall(args, theme, context)` and `renderResult(result, { expanded }, theme, context)` on the tool definition, default shell | `args`, `result.details` (`status`, `phases`, `plan`, `draftPath`, `diagnostics`) | Returns `Text(text, 0, 0)`; the host `Box` supplies padding and background |
| Control tool rows | The same two slots | `args`, `result.details` | Call and result are one `Text` line each |
| Model notice | `pi.sendMessage({ customType: "pi-subflow-notify", display: false, details }, { triggerTurn, deliverAs: "followUp" })` | `details`: `{ kind, runId, … }` | No renderer is registered for it: nothing is drawn and it never reaches the transcript |
| Transcript cards | `pi.appendEntry("pi-subflow-card", data)`; `pi.registerEntryRenderer("pi-subflow-card", (entry, { expanded, keyHint }, theme) => …)` | `data.kind`: `started`, `settled`, `question`, or `hole`, with the lines of section 6 | Appended once and never updated. No background and one column of left padding, like pi's own messages; the hint is `keyHint("app.tools.expand", "to expand")` |
| Command output | `pi.appendEntry("pi-subflow-output", { lines })`; `pi.registerEntryRenderer("pi-subflow-output", (entry, _context, theme) => …)` | The lines of `/agent`, `/workflow list`, `status`, and `doctor` | One `Text` per line; a line that starts with `✗` is `error` and one that starts with `!` is `warning` |

**Redrawing.**

- The store publishes a revision with every coalesced driver change (at most ten a second). The widget and the monitor keep a
  250 ms timer and call `tui.requestRender()` only when the revision or the elapsed second changed; `render()` never polls.
- Each component caches its lines by `(width, revision, second)`; `invalidate()` drops the cache, as a theme change or a
  resize requires. Lines are rebuilt as a new array; arrays returned by children are copied, never edited. A key press
  mutates state, then calls `invalidate()` and `tui.requestRender()`.
- Tool rows reuse `context.lastComponent` and call `setText`; their result slot stays empty while `isPartial` and nothing animates
  after the result, so they never start a timer. Cards are immutable: a theme change or the expand key is the only reason
  to render them again.

## 9. Edge cases

| Case | Behaviour |
| --- | --- |
| Zero phases | Cannot reach the display: the compiler rejects a script without a phase marker and the tool row shows `✗ 1 diagnostic · nothing ran`. An empty `phases` renders no graph row and omits `phases` from headers |
| One phase | `◉ name` on one line; `─ ◉ name` vertically; header `phases 0/1` |
| 30 phases | One line: the ladder ends in `✓27 → ◉ 收尾 → ○2`, and in a 30-column strip only below 17 columns, because that ladder is 17 wide; a strip wider than the terminal is clipped. Vertically the rows scroll inside the dialog body and the monitor window, the active phase kept in view |
| Long names, CJK, emoji | Measured and never split (section 2); a clipped CJK name may end one column early |
| Very long run name | Headers keep at least 8 columns and clip the end; the monitor title clips the end; the run list gives the name the flexible column |
| No active step | The live panel's now-line shows the newest log line, else `N queued · waiting for a slot`, else `between phases`; the steps section shows finished steps only |
| Error before start | No run exists and no panel appears: the tool row shows the diagnostics or `! Rejected · nothing ran` |
| Errored or stopped run | `✗` or `!`; the failed phase keeps its name in `error`; `r` resumes a stopped run and replays its journal, and is refused for an errored one |
| Superseded run | `›` in `muted` on the last list rows with a dim name, no stop or resume, dropped from the panel at once; the successor's header shows `amended from <id>` |
| More active runs than fit | The first line of the panel reads `+N more runs · /workflow`; whole blocks stay, runs waiting for the user first and then the most recently active (section 4) |
| A run settles | It leaves the panel and its card enters the transcript in the same update; no card when a tool call of this turn returns that settle |
| A run is paused | `║` in `accent` in the list and on the paused step in the table, and `paused` in `accent` before the elapsed time of its header; that time stands still and `r` or `p` resumes it |
| A run starts outside a tool call | A started card; none when the `workflow` tool row already records the start |
| Narrower than 40 columns | The panel drops the graph line and moves `phases d/t` into its header, and the word of the run's kind gives way where it no longer leaves the name its eight columns; the dialog and the monitor clip names first and keep title, options, and hints |

Open points before implementation:

- Still not drawn, because no scene of the fixture reaches it: a chart of another shape than one category axis against one
  numeric series, which the items section draws as its values (section 5).
- `◉`, `↺`, and `▸` are not in SF Mono and rely on the terminal's glyph fallback, as pi's own `◉` already does.
- A reply or a steer drafted from the monitor goes through the main agent; an inline answer box would be faster but puts a
  text input inside a custom screen.
