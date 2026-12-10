# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.2] - 2026-12-10

The confirmation dialog lets the user choose the model and the thinking level of every subagent before a run starts, and the
tool rows of the transcript survive the results pi kept with an older version.

### Added

- The confirmation dialog of a new run lets the user choose the model every subagent runs on. The `Model` fact of the
  summary names it, with the thinking level every subagent thinks at, and closes the facts, where the settings of the run
  stand: after the concurrency, the tools, and the budgets come the models and the levels the script and the definitions
  name, then what the run runs on. It is the row the marker reaches from `Approve and start` with one press of
  `tui.select.up`, marked like an option, with the value keeping its column; confirm on it opens the picker of the models the
  session offers (`ctx.scopedModels`, else the registry of pi), behind `Keep <what the run names>`, where a typed key
  filters the list as the pickers of pi do and `tui.editor.deleteCharBackward` takes a character off. The picker shows its
  rows and none of the options, on the rows the options had, and a pick returns to the summary on the row of the model. A
  pick beats what the script persona, an agent definition file, and the `subagentModel` setting name, and the run keeps it
  as `modelOverride` through a resume and an amend. The summary lists every model the script and the definitions name
  (`openai/gpt-5 · named by the script`) and marks them `overridden` under a pick; the monitor and the tool result show
  the model of the run as the user chose it; `MCP on` or `off` is said at the end of `Tools`. A question that can only be
  answered yes or no, as over RPC, names the models the script names and picks none. No tool takes the option: the model
  that calls `workflow` still cannot name a subagent model at call time.
- The first row of the picker is `Thinking`: it opens the levels the model in effect supports, as pi-ai decides them, and
  the pick is the level every subagent thinks at, over what a definition file and the session name; the run keeps it as
  `thinkingOverride`, as it was chosen, and the row of the model says the level beside the model. A model that does
  not support the level runs at the nearest one it does, as pi clamps every level, and the view of levels says so
  (`max is not a level of openai/gpt-5 · runs at high`). The row stays whatever the filter of the picker leaves. A
  `Thinking` fact lists the levels the definitions name, `overridden` under a pick. The extension reads
  `@earendil-works/pi-ai` for the levels a model supports, which is a peer dependency from here on.

### Fixed

- The expanded row of a `workflow` result that started a run reads the thinking level off the plan pi kept with the session,
  and a result kept before this release has none: the row threw, and as pi draws a session again each time it is opened,
  every session with such a result closed on the spot. The plan of a kept result is read with the thinking level and the
  picks of the user as what may be absent — the row says `thinking default` — and the row of a call or a result never throws
  on a frame: what cannot be drawn says so, in `error`, and the session opens. pi falls back to its own rendering only when
  the factory of a slot throws, not when the component it returned does.
- A call of one of the tools that pi turned away, its arguments failing validation, keeps no `details` to draw from. Its row
  drew `✓` over nothing and threw; it now says what pi said of it, in `error`, and every line of it when expanded.

## [0.2.1] - 2026-12-05

Notices wait out a compaction, and a waiting question or hole is said again after one.

### Fixed

- A notice no longer starts a turn in the middle of a compaction: pi is summarizing, and `/compact` has already aborted
  the main turn. The engine holds the notices until the compaction ends, whichever way it ends, and leaves out the ones
  that are news no more: a question that was answered, a hole that was filled, a run that settled or paused meanwhile. A
  manual compaction also says again each waiting question and hole whose announcement went out before it, since the turn
  that would have answered it may have gone with the abort. The reminder has a key of its own, kept in the record as any
  notice key is, so a resumed run does not repeat it; an automatic compaction strands nothing, because it aborts no turn.

## [0.2.0] - 2026-12-02

The live panel opens expanded and folds with the key that expands a tool result.

### Added

- The live panel opens expanded: the one run gives every waiting question, hole, live step, and queued step a line of its
  own, with its newest log lines under them. `ctrl+o`, the key that expands a tool result, folds it back to the glance and
  opens it again: pi reserves that key for itself, so the panel reads the state pi keeps rather than registering a key, and
  `/subflow widget expanded on|off` sets the form of the panel on its own. Only a press the panel could see turns it: one made
  while the panel is hidden folds pi's own output, and the form is read again when the panel shows and when a command sets it.
  With several runs the panel keeps one compact block each, whatever the form says.
- A step of the expanded panel reads as its name, then where it stands — the command or tool call it runs, the tail of what
  it thinks or writes while it calls no tool, `waiting for provider`, or `paused` — and then its metrics. The status takes what
  the name leaves and is clipped there, so the elapsed time and the tokens of a step show whole, and only where the name would
  have no room beside them do the metrics wait for a wider line. The tail of a thought or a reply reaches the panel every 40
  characters and at the end of its block, so it follows a long answer without flooding the run.
- The key that folds the panel is named on its last line, before `/workflow`: from 96 columns in the folded form, which is
  the one that carries a totals line, and from 80 in the expanded one. The key is read with the size the layout is made for,
  so a layout says the same thing whatever the keymap holds, and a rebind repaints the line.
- The glyphs of the live steps pulse through `◉ ◍ ◎ ◍` while they work, a frame every 150 ms. The line that names a run
  opens with `Workflow` in `accent` — `Delegation` for a run that started from tasks without a script — and a word never
  moves, so that line reads the same in every frame. Where the word no longer leaves the name its eight columns, it gives
  way, and the name stands where the glyph of a run used to stand. The frames stop as soon as no glyph would move: every run
  settled, paused, or waiting for the user or the provider, and one whose steps all wait.

## [0.1.1] - 2026-11-29

Fixes found by the release CI on Linux.

### Fixed

- Stopping a run now waits for its in-flight commands to be over, bounded by the kill grace and
  its escalation, so nothing the script started outlives a stop that reports the run ended. A stop
  used to resolve while a command had only been signalled, and a loaded machine could see its
  process still alive behind an ended run.
- The transcript of a subagent's session starts whole when the session file it pinned is found
  gone. A filesystem that hands a deleted file's inode back to a file recreated under the same
  name made the read grow the new file from where the old one stopped, returning stale messages.
- The tests hold on fast and slow runners alike: the git log test accepts the `Z`-suffixed UTC
  dates git writes from 2.45 on, the regex-worker deadline test allows a coarse timer clock its
  few milliseconds, the driver-limits test waits for an ask to reach the pending pool instead of
  racing it, and the unwritable-record helper retries when the engine's coalesced record write
  lands between its `rm` and its `mkdir`.

## [0.1.0] - 2026-11-28

First release.

### Added

- Subagents for pi, started by pi-subflow as `pi` child processes: one per ask, a persisted
  conversation per named subagent, an explicit tool allowlist, no MCP and no discovered extensions
  unless asked for, and up to three questions per ask that reach the main agent. A subagent runs on
  the model of the session unless the script persona or an agent definition names one; the
  `subagentModel` setting is the only global override, and no tool takes a model parameter, so the
  model that calls one cannot spend your balance on a model you did not choose.
- `workflow`: a run from a TypeScript script compiled against a facade — typed asks, named phases,
  commands, reads, reports, six kinds of artifacts, holes filled while the run goes on, and
  channels — with a plan the user approves before anything starts.
- `workflow_delegate`: one or more tasks with no script, in parallel or serial, with an agent
  definition, a persona, MCP, a git worktree of its own, a working directory, a time limit, a
  report file, a schema for the answer, or a copy of the conversation that issued the task
  (`context: "fork"`). A failed task errors the run and names it; the answers of the tasks that
  succeeded still come.
- `workflow_run`, `workflow_steer`, and `workflow_reply`: look at a run, wait for it with a bound,
  stop, pause, and resume it, steer a subagent, answer its questions, and fill holes.
- Recorded runs: every ask, command, read, and answer is journaled as it happens. A stopped run
  resumes without repeating finished work, an amended run imports the finished work of the one it
  replaces, a run interrupted by a restart is offered at the next session start, and replaying a
  long run does not slow down with its length.
- Budgets that hold: `timeout_ms` bounds the wall-clock time of a whole ask, retries included, with
  time spent paused not counted; `max_tool_calls` counts the calls of every attempt of an ask
  together; `max_cost` caps what a run may spend.
- Agent definition files in `.pi/agents/` of a project and `agents/` of the agent directory, with
  `/agent list` and `/agent show`.
- Authoring agent definitions in the terminal: `/agent create`, `/agent edit`, `/agent remove`,
  `/agent cancel`, `/agent disable`, and `/agent enable`, with a temporary `workflow_agent` tool
  that drafts and validates a file, a review screen, and up to three test runs per authoring. The
  user alone saves the file, and the save writes exactly the text the review showed.
- The terminal: a live panel above the editor, the `/subflow` monitor with a subagent's transcript,
  cards in the transcript, and `/subflow doctor`. Notices and cards cap what they show, so a long
  report cannot flood the transcript, and the monitor re-reads a transcript only when it changed.
- `/subflow doctor`: checks the `pi` child, the sandbox, the compiler, git, the storage directory,
  and the stored runs of the project, warns about settings it could not read and agent definitions
  it cannot use, and names the fix for whatever does not. It also names each stored run directory
  whose record cannot be read — a `run.json` truncated by power loss, for example — with its fix.
  The check touches nothing.
- `/goal <goal text>`: goal mode. A run is synthesized from the goal and started like any other,
  with the plan approved first: a planner writes tasks and objectively checkable acceptance
  criteria, a worker carries the tasks out, a verifier checks every criterion against the
  workspace, and a bounded fix-then-reverify loop runs between them (`subflow.goalMaxRounds`, 3 by
  default). The verdict table is kept as the primary goal-report artifact; criteria that still fail
  after the last round end the run with `AcceptanceFailed`, which names them — never a silent pass.
- An integration surface for other extensions on pi's event bus: `pi-subflow:*` events and RPC
  methods, and a usage ledger. A new run asked for over RPC needs the same approval as one started
  by the model.
- Workspace safety: `files.read`, `files.grep`, `files.glob`, the path argument of `git diff`, and
  artifact publish sources never follow a symbolic link out of the workspace, and `files.grep`
  tests the script's pattern in a worker with a deadline, so a pathological pattern fails the
  search instead of freezing the session.
- The TypeScript compiler loads the first time something needs it — a run, a hole fill, or a
  snippet to compile — so sessions open about 140 ms faster and only pay the module load when they
  compile.

### Docs

- The README documents the user-facing behavior and the events table. The behavior of each module
  is documented in its JSDoc and pinned by the tests in `__tests__/`; the terminal mockups live
  with the display test in `__tests__/fixtures/display-mockups.md`.
