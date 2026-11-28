# pi-subflow: authoring agent definitions

This document is the reference for authoring agent definitions: the `/agent` commands, the flow an
authoring takes, and the rules behind it. The implementation lives in `subagent/agents.ts`,
`agent-authoring.ts`, and `agent-command.ts`. The screen in section 5 is a sketch, not a render.

## 1. Goals

1. **The model drafts, the user decides.** The model turns a request into a definition, explains it, and revises it. The
   user is the only one who saves it.
2. **The tool is not part of a normal turn.** Nothing that writes an agent file is declared to the model outside an
   authoring, so a turn about something else never ends in a new agent.
3. **What is saved is what was shown.** The user confirms the whole file, and the file on disk is that text.
4. **What is saved always loads.** The authoring flow writes through the validator every definition is loaded with.
5. **Without a terminal UI nothing is written.** A session nobody can confirm in gets the proposal as text.

## 2. Commands

```text
/agent create <name> [--scope project|user]
/agent edit <name>
/agent remove <name>
/agent cancel
/agent disable <name>
/agent enable <name>
```

`create` requires a name; the authoring opens for that name and the model drafts its definition. `remove` takes one name.
`cancel` ends an open authoring at any point and writes nothing. `disable` and `enable` keep a definition from spawning or
let it spawn again.

Not implemented yet (future work): `create` without a name, where the model asks for one, and
`--from <run id>`, which would seed the draft with the persona of one agent of a past run — the persona of an
`agent(…)` call in its script or the `persona` of a delegation task — so a subagent that worked well in a script
becomes a definition. `remove --scope` is likewise not implemented; removal uses the resolved definition of the
given name.

## 3. Authoring flow

An authoring is one state of the session, `idle → open → saved` or `discarded`. `/agent create` and `/agent edit` open it
and nothing else can.

1. **Open.** The command resolves the target (section 8), makes `workflow_agent` visible to the model (section 4), and sends
   the main agent a custom message (`customType: "pi-subflow-authoring"`, `display: false`, `triggerTurn: true`) that the
   transcript does not show. It carries `{ action, name?, scope, targetPath, existing?: <the current file>, tools: <the
   names of the session's tools>, models: <the ids the session can use>, projectTrusted }` and the instruction to draft.
2. **Draft.** The model reads what it needs with its normal read-only tools, asks the user at most two questions when the
   request leaves the role or the tools unclear, and calls `workflow_agent` with a complete draft. It may not write a file
   itself; the authoring message says so, and a write into an agent directory during an authoring is reported to the user.
3. **Review.** `workflow_agent` validates the draft and opens the review screen (section 5). The tool call returns when the
   user decides: `saved`, `edited` (with the fields the user changed), `test-run` (with the task), or `discarded`.
4. **Revise.** After `edited` the model proposes again with the user's values kept and its own text adjusted to them. After
   `test-run` the model reads the transcript of the test and may revise once. At most eight proposals per authoring.
5. **Close.** `saved` writes the file atomically and appends a card (`Agent saved · reviewer · <path>`). `discarded` writes
   nothing. Both end the authoring: `workflow_agent` is taken out of the active tools in the same update.

An authoring also ends when the session ends, when `/agent cancel` runs, or after ten minutes without a call to
`workflow_agent`; each way writes nothing that was not already saved.

## 4. The temporary tool `workflow_agent`

pi 1.6.0 makes the tool temporary for real, not by convention. It is registered once with `exposure: "direct"` and
`defaultActive: false`, so it is not declared to the model. Opening an authoring calls
`pi.setActiveTools([...pi.getActiveTools(), "workflow_agent"])`; closing one removes the name the same way. As a second
lock, `execute` fails with `authoring_closed` when no authoring is open, so a call that raced with the close does nothing.

| Field | Meaning |
| --- | --- |
| `action` | `propose` (default) or `test_run` |
| `draft` | The complete definition: `name`, `description`, `whenToUse?`, `model?`, `thinking?`, `tools?`, `mcp?`, `maxToolCalls?`, `system` |
| `task` | For `test_run`: the instructions of the one ask |
| `summary` | One sentence for the user on what changed since the previous proposal |

The result is `{ decision, path?, edits?, validation? }`. A draft that does not validate is not shown to the user: the
result is `decision: "edited"` with `validation: [{ field, message }]` and the model corrects it. A `test_run` runs one ask
on the same engine as a delegation: `delegate.ts` synthesizes a script whose `agent(<name>, <the draft as a persona>)` gets
the task, as a run named `agent test: <name>` with `source.kind: "delegate"`, kept for one day. Its transcript opens in the
monitor, and the result carries the answer, the usage, and the run id. At most three test runs per authoring; each one
spends tokens, and the review screen says so.

## 5. Review screen

An inline `ctx.ui.custom` component in the editor slot, with the frame of the confirmation dialog in
`tui/confirm.ts`.

```text
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 New agent: reviewer                                                                            user scope
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 ▸ Name            reviewer
   Description     Reviews a diff for defects; reports file:line
   When to use     Before a branch is merged
   Model           provider/model                         the run's model when omitted
   Thinking        high
   Tools           read, grep, bash                       3 selected
   MCP              off
   Max tool calls   0                                     unlimited
   System prompt    14 lines · 1,842 characters           enter to edit
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
   │ You review diffs for defects. You read the whole change before you judge it, and you report
   │ every finding as `path:line: what is wrong and why`. You never edit a file.
   │ …
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 ▸ Save
   Test run
   Discard

 ↑↓ select  enter choose  e edit a field  escape discard
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
```

- **Fields.** One row each, the label in `muted` in a 16-column column. `e` edits the selected row: a text field opens pi's
  multi-line editor (`ctx.ui.editor`); a value with a fixed set opens a selector (`ctx.ui.select`).
- **Model picker.** A selector of the ids the session can use, with the run's model as the first entry (`<the run's
  model>`), plus `Other`, which opens a text field. It lists what the session's model registry has, the list `/model`
  shows, narrowed to the models the session is scoped to.
- **Tools picker.** A list of the session's tools with their one-line descriptions; space turns a tool on or off and
  `enter` confirms. Three presets stand above the list: `Read-only` (`read, grep, find, ls`), `Read and edit`
  (`read, grep, find, ls, edit, write`), and `Everything`, which selects all and adds `bash` on every platform. A tool a
  subagent never gets (`childExcludeTools`) is shown in `dim` and cannot be turned on.
- **System prompt.** `enter` on the prompt row opens the multi-line editor with the draft; what comes back is the prompt,
  with no other change.
- **Save** is the first option and no single key saves: the dialog can open while the user is typing.
- **Test run** asks for the task with a text field, prefilled with the `task` the model proposed, then closes the screen
  while the ask runs. The live panel and the monitor show the test like any run; when it settles the review screen opens
  again with the answer under the prompt and the tool result carrying the run id.
- **Discard** ends the authoring with `discarded`.

Height, scrolling, and keys follow the confirmation dialog: the body scrolls as one block when it does not fit, and
`tui.select.cancel` discards.

**`/agent edit`.** The same screen with `Edit agent: <name>` and a second page, **Diff**, switched with `←` `→`: the old
file and the new one as a unified diff behind a `│` gutter, added lines in `success` and removed lines in `error`. The
first page shows only the fields that differ. Saving an existing file replaces it atomically; the old text is kept as
`<name>.md.bak` in the same directory until the next successful edit.

## 6. `/agent remove`

No model is involved. The command shows a confirmation with the path, the scope, and the runs of this workspace that read
the definition in the last 30 days (`used by 4 runs, the last one today`), then moves the file to
`<agentDir>/agents/.trash/<name>.<epoch seconds>.md`, where it stays for 30 days before retention deletes it. It refuses a
path outside the two agent directories and a name that is not a safe file name.

## 7. Without a terminal UI

- **RPC mode.** There is no review screen. `workflow_agent` falls back to `ctx.ui.confirm("Save agent <name>?", summary)`
  with one line per field and the prompt after it, as the confirmation of a run does. Without an answer the result is
  `discarded`.
- **No UI at all** (`print`, `json`). The tool never writes. `propose` returns `decision: "proposal"` with the complete file
  text and the path it would be written to, the model shows it to the user, and saving it is the user's doing.
  `autoApprove` does not apply: it approves runs, not agent files.

## 8. Validation and path safety

- The name must match `/^[a-z0-9][a-z0-9._-]{0,63}$/` (see `subagent/agents.ts`). The target path is built from the name and the
  scope alone, so a name can never carry a separator or `..`; the result is then checked to lie inside the agent directory
  after both are resolved, and the directory is resolved through the file system so a symbolic link cannot lead elsewhere.
- `project` scope needs a trusted project; otherwise the review screen offers `user` scope only and says why.
- The draft is validated with `validateAgentDefinition`, the function the loader uses, so a file that passes here loads
  later. Writing goes through one `serializeAgentDefinition` that emits the frontmatter keys in the order
  `subagent/agents.ts` declares, and a test asserts that loading what it wrote gives back the draft.
- A file is written to a temporary name in the same directory and renamed into place. An existing file is replaced only
  from `Save` on the diff page.

## 9. Tests

- `workflow_agent` is not in `pi.getActiveTools()` outside an authoring, is added when one opens, and is removed on save,
  discard, `/agent cancel`, session end, and the idle timeout; `execute` fails with `authoring_closed` after each.
- The model receives the authoring message once per open, and the transcript never shows it.
- Names with `/`, `\`, `..`, uppercase, and wide characters; a symbolic link from the agent directory to another one; an
  untrusted project with `project` scope.
- A draft that does not validate returns `validation` and opens no screen; eight proposals end the authoring.
- Saving writes atomically and a saved file loads with the loader every definition is loaded
  with; a `.bak` is kept on edit; removal moves the file to
  `.trash` and refuses a foreign path.
- RPC falls back to `ctx.ui.confirm`; `print` and `json` return a proposal and write nothing.
- The review screen and the diff render at 120, 80, and 60 columns with no line wider than the width.

## 10. Open questions (future work)

- Whether the model registry is reachable from an extension at the moment the review screen opens, or only inside an event;
  if only inside an event, the list is taken when the authoring message is sent.
- If `--from <run id>` is added later, whether it should also offer the tools and the model that agent ran with, or the
  persona text alone.
