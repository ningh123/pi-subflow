---
name: pi-subflow
description: Write and run pi workflows, TypeScript scripts that give subagents their tasks in phases, and delegate single tasks without a script. Use when the user asks for a workflow, a plan carried out by several subagents, a review or migration split into steps, or a task to hand to a subagent.
---

# pi-subflow

pi-subflow gives pi subagents. A **workflow** is a short TypeScript script that decides which subagents to start, what to tell them, and what to do with their answers. A **delegation** is one or more tasks with no script. Both run as a *run*: the user sees it in the live panel and in `/subflow`, and you steer it from the conversation.

## 1. Workflow or delegation

| The task | Use |
| --- | --- |
| One task, or a few independent or serial tasks, each answerable by one subagent | `workflow_delegate` with `tasks` |
| Steps that depend on earlier answers, loops, a gate on a command, typed answers, several phases the user should approve as a plan | `workflow` with `action: "create"` and a `script` |

A delegation is a workflow too, so everything in section 8 applies to it.

## 2. What happens when you create a run

1. `workflow` compiles the script. Diagnostics come back and nothing runs: fix the script and call again.
2. The user sees the plan: every phase, the command set, the model — the one of the run and every one the script or an agent definition names — the tools, the budgets, and every warning. A new run starts only after the user approves it. The `Model` row of the dialog, one press up from `Approve and start`, opens a picker with a type-to-filter in which the user picks the model every subagent runs on, from the models the session offers; it beats what a persona, a definition file, and the `subagentModel` setting name, and the run keeps it. The `Thinking` row at the top of that picker picks the thinking level every subagent thinks at, from the levels the model in effect supports; it beats what a definition file and the session name, and the run keeps it as it was chosen. Say what the run is for before you call the tool, and do not call it again while the dialog is open.
3. On approval the run starts in the background and the call returns `{ run_id, status, draft_path, plan }`.
4. When the run settles, waits for an answer, or stalls, you are woken with a notice that says what happened and which call to make next.

Give the run a `name` in the user's language: it is what the user reads in the panel.

## 3. A script

A script is the body of an async function. Top-level `await` and a final `return` are allowed; `import`, `export`, and `declare` are not. Everything the script can call is declared by the package.

```ts
phase("Survey the change");

interface Note {
	/** What the file does, in one or two sentences. */
	summary: string;
	/** What looks wrong, with a line number. Absent when nothing does. */
	risk?: string;
}

const paths = await git.changedFiles();
const notes = await Promise.all(
	paths.map((path) => agent(`reader-${path}`, "You read one file and describe it.").ask<Note>(`Read ${path}.`)),
);
const risks = notes.flatMap((note) => (note.risk ? [note.risk] : []));

log(`${risks.length} risks`);
return { files: paths.length, risks };
```

## 4. Rules the compiler enforces

A rule that is broken is a diagnostic with a line and a column; nothing runs.

- **Every script has a phase.** `phase("…")` takes a non-empty string literal and stands as a statement of its own, never inside the callback of an array method such as `.map`. A marker covers the steps that follow it to the end of its block, nested blocks included. Each phase owns at least one `ask` or `world.run`. A marker inside a function covers the steps that follow it in that function, and the steps of a function that has no marker of its own count for every phase that calls it (section 6).
- **A facade callable is called where it is named, never read as a value.** `world.run("ls")` is right; `world["run"]("ls")`, `world.run.call(world, "ls")`, `const { read } = files`, `const w = world`, and `{ ...agent("x") }` are refused (9001), because the compiler could no longer give the call its site. The same holds for `phase`, `log`, `report`, `hole`, `channel`, `future`, `model`, `files`, `git`, `artifact`, `ask`, and `steer`.
- **A top-level binding has a name of its own.** A variable, function, class, or enum declared at the top level cannot be named like a facade global (`agent`, `model`, `args`, `run`, `log`, `report`, `artifact`, `phase`, `hole`, `files`, `git`, `world`, `channel`, `future`), cannot be `tools` or `console`, which the sandbox declares around the script, and cannot start with `__` (9016).
- **A script is plain ECMAScript 2020.** Decorators, `accessor` properties, `#private` members, and `using` are refused (9017): the helpers they need never reach the sandbox.
- **Two calls do not pass the same name.** A name identifies the subagent for the whole run; an amended run recognizes its work by the name.
- **A command is a string literal.** `world.run("npm", ["test"])` is right; `` world.run(`npm ${script}`) `` is not. Put what is known only later into the arguments.
- **A model id is a string literal**: `agent("a", { model: "provider/model" })` or `model("provider/model")`.
- **Nothing depends on the clock or on randomness.** `Date.now`, `new Date()`, `Math.random`, `fetch`, timers, `globalThis`, and `eval` are rejected: a resumed run must take the same path it took before.
- **An ask's type is data.** The type argument of `ask<T>` and `hole<T>` is built from `string`, `number`, `boolean`, `null`, literals, arrays, tuples, unions, and object types declared in the script. Functions, classes with anything but fields, `any`, `unknown`, built-ins such as `Map`, and types declared in a declaration file are rejected.

## 5. Subagents

A subagent starts from an empty conversation and keeps what it learned across its asks. It has the tools `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls` (plus `powershell` on Windows); it has no MCP servers unless you ask for them.

```ts
const worker = agent("implementer", {
	system: "You change as little as possible and run the tests after every change.",
	model: "provider/model",
	maxToolCalls: 200,
	worktree: true,
});
const answer = await worker.ask("Make the coupon test pass.");
const review = await worker.ask<Review>("Review your own change and list what you would still fix.");
```

- **Named definitions.** A name written out in the script, such as `agent("reviewer")`, refers to the agent definition file of that name (`.pi/agents/<name>.md` in the project, `agents/<name>.md` in the agent directory) when the call has no `system` of its own. The run does not start until the file exists; the file supplies what the call leaves out, and what the call says wins. `workflow_delegate` with `action: "list"` shows the definitions the workspace offers. A name computed while the run goes on, such as `` agent(`reader-${path}`) ``, names no file and needs a persona.
- **A persona** has `system`, `model`, `mcp`, `maxToolCalls`, `timeoutMs`, `cwd`, `outputPath`, `worktree`, `context`, and `label`. `0` or omitted for `maxToolCalls` and `timeoutMs` means no limit of its own. `maxToolCalls` counts the tool calls of one ask, every attempt of it together; `timeoutMs` is the wall-clock time of one ask, retries included, and is at most 2147483647 ms. `worktree: true` gives the subagent a git worktree of its own; its changes are kept as a patch. `cwd` puts it in another directory. `outputPath` names a file the subagent writes its full report to; it then answers with a short summary, and an ask whose file is missing when the subagent finishes fails with `OutputMissing`. A delegation task sets the same file with `output` (section 13). `context` is `"fresh"` (the default, an empty conversation) or `"fork"` (a copy of the current conversation, so the subagent reads what happened before its first task). `label` is a short display name of at most 40 characters shown where the run lists what it is doing. A delegation task sets the same two fields (section 13). The `model` a persona names is what its subagent runs on unless the user picks a model for the whole run in the confirmation dialog; name a different model only where the task needs it, since the user sees every one you name and approves them.
- **A worktree keeps its work as a patch.** After every ask of a subagent that works in a worktree, all of its changes are saved as a patch: what it left uncommitted and what it committed alike. The patch is `agent.worktree?.patchPath`, an absolute path that exists after the subagent's first answer. Nothing reaches the workspace by itself: a later step applies the patch, and branches on `exitCode`, because a patch fails to apply where an earlier one changed the same lines. A completed run removes the worktree and its branch and keeps the patch.

```ts
const worker = agent("implementer", { system: "You change as little as possible.", worktree: true });
await worker.ask("Make the coupon test pass.");
const patchPath = worker.worktree?.patchPath;
if (patchPath === undefined) throw new Error("The subagent left no worktree.");
const applied = await world.run("git", ["apply", patchPath]);
if (applied.exitCode !== 0) throw new Error(`Its patch does not apply to the workspace:\n${applied.stderr}`);
```

- **Fan out with one subagent per item.** Asks given to one busy subagent wait for each other, so a loop over the same agent runs one ask at a time. For parallel work create one subagent per item and await them together, as in section 3. At most 5 asks run at a time by default; the session's `maxConcurrentSubagentsPerSession` setting is the hard cap, and a run's `maxConcurrentSubagentsPerRun` can lower it. The others are queued and start in turn.
- **A failure of the provider that passes is retried.** A rate limit, an overload, or a network error fails the ask as `Transient`; the ask waits and starts again on the same subagent session, for at most `transientMaxAttempts` attempts in all (8 by default). The ask then fails with that error, which the script can catch like any other.
- **A typed answer** is checked against a schema the compiler derives from `T`. Describe the properties with a JSDoc comment on the line above each one: the schema passes the descriptions on to the subagent, and a comment at the end of a property's line is not read. Without a type argument the answer is the text of the final reply.
- **Steer while it works.** `agent.steer(message)` returns `"delivered"`, `"queued"` (the subagent was idle; it gets the message with its next ask), or `"missed"`. The `"follow_up"` mode waits until the current turn has ended.
- **A subagent that is unsure asks.** Its question reaches you as a notice with a `question_id`; answer it with `workflow_reply` and `action: "answer"`. A subagent may ask three times per ask; after that it proceeds on its own judgment, so write what it needs to know into the instructions.

Write instructions that stand on their own: the goal, the files or commands that matter, what the answer should look like. The subagent does not see this conversation.

## 6. Phases

A phase only names a stretch of the script; it starts nothing and waits for nothing. It is what the user approves, so write the names as short steps in the user's language and keep the markers at the top level of the script:

```ts
let attempts = 0;
while (attempts < 3) {
	phase("Check that the tests still pass");
	const tests = await world.run("npm", ["test"]);
	if (tests.exitCode === 0) break;
	phase("Fix what fails");
	await worker.ask(`The tests fail:\n${tests.stderr.slice(-2000)}\nFix the cause, then stop.`);
	attempts += 1;
}
phase("Summarize");
await worker.ask("Summarize what you changed.");
```

Markers with the same name are one phase, so a loop shows as a loop in the graph.

The plan, and not the moment a step runs, decides the phase of every step. A step after a block that held a marker is in the phase around the block again. A marker inside a function covers the steps that follow it in that function and is a phase of its own; the steps of a function that has no marker of its own count for every phase that calls it. So write a helper either with a marker of its own, as a step of the plan, or without one, as part of each phase that calls it.

## 7. Holes: a step to write later

A hole is a typed gap. When the run reaches a hole that nobody has filled, that branch waits and the rest goes on; you are woken with the hole id and fill it with `workflow_reply`, `action: "fill_hole"`.

```ts
interface Rollout {
	/** Who gets the change first. */
	audience: string;
	/** True to ship it behind a flag. */
	behindFlag: boolean;
}

phase("Decide the rollout");
const blockers = await scout.ask<string[]>("List what blocks the release.");
const rollout = await hole<Rollout>("pickRollout", `${blockers.length} blockers were found. Decide the rollout.`);
log(`Rolling out to ${rollout.audience}`);
```

The name is a string literal that no other hole and no phase uses, `T` is given explicitly, and the call is awaited where it stands: `const value = await hole<T>(…)` or `return await hole<T>(…)`, never inside an array-method callback. A fill is an async function that runs in the place of the hole, sees the bindings declared before it, and returns the value.

- **A fill returns a value; it cannot assign to a binding of the script** (9015). It gets the bindings around the hole as parameters, so a write to one never reaches the script: return what the script should keep and let the script assign it.
- **A fill sees only a binding that has a value where the hole runs** (9012): never one declared after the hole, never one whose own declaration encloses the hole, never one named like a facade global, which the fill would read instead, and never one that may still be uninitialized, as inside a `function` that can run before a binding is declared, or in a clause of a `switch` that can be reached past one.

## 8. While the run is going on

- **Look.** `workflow_run` with `action: "get"` returns the snapshot: status, phases, steps, agents, usage, error, and what waits. `transcript` shows the last messages of one subagent's session.
- **Wait, with a bound.** `wait` blocks the call until the run settles, until `timeout_ms`, or until the run waits on you; a user message cannot be read while you wait, so prefer to end the turn and let the notice wake you. A run that reads as going on while nothing drives it, as one whose process is gone, is refused at once with the reason.
- **Change a subagent's course.** `workflow_steer` sends guidance to a running subagent or queues it for its next ask.
- **Answer or fill.** `workflow_reply` answers a question or fills a hole.
- **Change the plan.** `workflow` with `action: "amend"` and the `run_id` stops the running run, imports its finished work, and starts the new script without asking again. Leave out the script and pass only `max_concurrency` to retune a running run in place. Everything that can fail is checked before the old run is stopped, `WorktreeUnavailable` included when a run with worktree subagents finds the tree no longer clean; if the new run still cannot start, the old one is put back as `stopped`.
- **Stop, pause, resume, discard.** `workflow_run` with `stop`, `pause`, or `resume`. A paused run keeps what it has and continues when resumed; a stopped run resumes by replaying its journal. `discard` gives up for good a run that nothing drives, as one interrupted by a restart whose process is gone: it is not offered at the next session start, and its artifacts stay. `stop` on such a run discards it the same way.

Amend, steer, and reply never ask the user. Only a new run does.

## 9. Commands, files, and git

`world.run` runs a command with a fixed argument vector and no shell: there are no pipes or redirects. The working directory is the workspace. The promise resolves for every exit code, so branch on `exitCode`.

A command runs once per call and its result is recorded. A command that was interrupted runs again from its start when the run goes on: one cut off by a pause, one whose run was stopped before the result was recorded, or one whose host was lost. So **a command with side effects must be idempotent**: run twice, it must do what it does run once. The `timeoutMs` of a command counts from its start, and at most 16 commands of a session run at once; the others wait their turn.

```ts
const lint = await world.run("npx", ["biome", "check", "."], { output: { tail: 4096 } });
if (lint.exitCode !== 0) throw new Error(`The code does not pass the linter:\n${lint.stdout}`);
```

`files.glob`, `files.read`, and `files.grep` read the workspace; `git.changedFiles`, `git.diff`, `git.status`, and `git.log` read git. Nothing here writes: writing is a subagent's job. Each answer is recorded, so a resumed run gets the same answer back.

## 10. What the user keeps

- `log(message)` shows a progress line in the monitor.
- `report(item, tag?)` publishes an intermediate result. Tag an item with the id of a declared `artifact.chart`, `artifact.table`, `artifact.metrics`, or `artifact.board` to feed it: each item becomes a point, a row, a tile, or a card. Declare a preset once, at the top level of the script.
- `artifact.file(id, path)` and `artifact.markdown(id, content)` publish what the user keeps. Mark the main deliverable with `primary: true`. An id is a string literal.

```ts
artifact.table("findings", { title: "Findings", columns: [{ field: "file" }, { field: "issue" }], key: "file" });

phase("Review");
const findings = await reviewer.ask<Finding[]>("Review the change and list what is wrong.");
for (const finding of findings) report(finding, "findings");
const markdown = findings.map((finding) => `- ${finding.file}: ${finding.issue}`).join("\n");
await artifact.markdown("report", markdown, { title: "Review report", primary: true });
```

Write titles and phase names in the user's language.

## 11. Streams between stages

A `channel` passes items from one stage to another while the run goes on; `future` starts a block at once instead of when awaited.

```ts
artifact.table("pieces", { title: "Pieces", columns: [{ field: "source" }, { field: "translation" }], key: "source" });

phase("Translate");
const translated = channel<Piece>("translated");
future(async () => {
	for (const piece of pieces) translated.send(await translator.ask<Piece>(`Translate:\n${piece.source}`));
	translated.close();
});
for await (const piece of translated) report(piece, "pieces");
```

Close every channel: one that nobody closes fails the run as `ChannelDeadlock` once nothing in flight could send to it.

A `future` that fails with no handler ends the run with that error. The failure is reported the moment it is seen with nothing attached, so a handler that comes later, after the script awaited something else, is too late. Handle a block when you make it, with `future(...).catch(…)`, when you await it later; a block awaited right after the loop it feeds is handled in time.

## 12. Errors before the run, and errors a script can catch

**Before the run starts.** A call can be refused while nothing has run and nothing has been written. Fix the cause and call again.

- Diagnostics: the script breaks a rule of section 4.
- `AgentDefinitionNotFound`: a name written out in the script has no definition file. Run `/agent create <name>` to author it in the terminal, write the file by hand, or give the `agent(…)` call a persona with a system prompt.
- `script_unchanged`: an amend whose script equals the one the predecessor ran.
- `WorktreeUnavailable`: an amend of a run with worktree subagents whose tree is no longer clean, or whose patch is missing. The old run is not stopped.
- An invalid argument, such as a `cwd` that does not exist or a `max_concurrency` that is not a whole number of at least 1.

**While the script runs.** Ask text, personas, and command arguments are matched by content when a run is resumed or amended, so keep the run id, times, and other changing values out of them; `run.id` is there for display.

| Code | Meaning |
| --- | --- |
| `DuplicateAgent` | A computed name was used twice |
| `ResultValidation` | A typed answer did not match its schema |
| `AgentFailed` | The subagent ended without a final answer |
| `BudgetExceeded` | A `maxToolCalls`, `timeoutMs`, `maxCost`, or spawn cap ran out |
| `Cancelled` | The run was stopped while the call was in flight |
| `WorldError`, `ReadError`, `GitError` | A command, a read, or a git call failed; a missing `cwd` is a `WorldError` |
| `WorktreeUnavailable`, `OutputMissing` | No worktree could be made; an `output` file was not written |
| `ChannelClosed` | `send` after `close` |
| `CommandNotAllowed` | The script started a command it does not name by a string literal |
| `InvalidLimit` | A `timeoutMs` above 2147483647 ms |
| `CallSiteMissing` | A facade call reached the host through a value the compiler could not follow, as `const h: any = agent(…)`; call the facade where it is named |
| `Transient` | The provider failed the ask in a way that passes, for `transientMaxAttempts` attempts in all |

A failed ask rejects the promise of that ask. Let it end the run when the step is needed; catch it when the run should go on. `TaskFailed` is thrown by no call: it is the error a delegation ends with (section 13).

## 13. Delegation without a script

```text
workflow_delegate { action: "run", tasks: [
  { agent: "reviewer", task: "Review the diff of src/checkout.ts and report defects." },
  { name: "writer", task: "Update the changelog.", worktree: true, timeout_ms: 600000 },
] }
```

- A task has `task` (required), `agent` (a definition file), `name`, `persona`, `mcp`, `worktree`, `cwd`, `timeout_ms`, `output` (a report file the subagent writes), `output_schema`, `context` (`"fresh"` or `"fork"`, as in section 5), and `label` (a short display name). A task cannot name a model: a subagent runs on the model of the session, or the one its definition names.
- `mode` is `parallel` by default or `serial`; a serial task receives the previous answer.
- `async` is `true` by default: the run goes to the background. With `false` the call blocks until the run settles or waits on you.
- `resume` continues the conversation of one subagent of an earlier run with a new task.
- A delegation asks for no confirmation unless the `confirmDelegate` setting is on.
- A delegation reports every task. When at least one task fails, the run ends with the error `TaskFailed`, which names each failed task with its error. The answers of the tasks that succeeded are still reported: in the notice (up to its 16,000-character ceiling) and in the result of a blocking call, each cut to 2,000 characters; `workflow_run get` returns them whole. A serial delegation stops at the first failure and says how many tasks after it did not run.

## 14. Saved workflows

`workflow` with `action: "save"` stores a script that can be started again by name. It takes `name`, `scope` (`project` or `global`), and exactly one of `script` and `script_path`. The script is checked before anything is stored: one that does not compile comes back as diagnostics and nothing is written. A name that is stored already is refused unless `overwrite` is `true`. Its file starts with a comment that holds JSON:

```ts
/* pi-subflow
{ "name": "pr-review", "description": "Review the changes of one pull request",
  "whenToUse": "When the user asks to review a pull request",
  "args": { "pr": { "type": "string", "required": true, "description": "PR number" } } }
*/
```

`args` is checked before the run and read in the script as `args.pr`; narrow it before use, for example `String(args.pr)`. `list_saved` shows what is stored.

## 15. The user's side

- `/subflow` manages the runs: no arguments (or `monitor`) opens the monitor — the runs, the steps of one run, its log, and a subagent's transcript. It also takes `list`, `status [<id>]`, `stop <id>`, `resume <id>`, `pause <id>`, `discard <id>`, `steer <id> <message...>`, `save <id> <name>`, `run <name> [<args>]`, `widget on|off` (show or remove the live panel) or `widget expanded on|off` (fold or expand the one run in it), `doctor`, and `help`.
- `/workflow` makes a workflow: `/workflow <goal text>` asks the model to author one with the `workflow` tool; `/workflow new <name>` writes a scaffold of a saved workflow for the user to edit, then start with `/subflow run <name>`; `/workflow list` shows what is stored. It never manages runs.
- `/goal <goal text>` starts a synthesized delivery loop for a stated goal: a planner writes the tasks and the acceptance criteria, a worker carries the tasks out, and a verifier checks every criterion, with a bounded fix-then-reverify loop between them. Criteria the verifier adds beyond the plan are reported, but only the criteria of the plan block delivery; if a re-verify fails mid-loop, the run still reports the verdict trail and keeps the report artifact. When you author a script for a goal-shaped task yourself, you can write the same loop by hand: a phase that asks for the criteria, a phase that carries them out, and the retry loop of section 6 around the verifier's ask.
- `/agent list` and `/agent show <name>` show the agent definitions of the workspace. To create one, run `/agent create <name>` to author it in the terminal, or write the file by hand; the definitions live in `.pi/agents/` of the project or `agents/` of the agent directory.
- A new run needs the user's approval in the terminal. Tell the user what the run will do before you start it.
