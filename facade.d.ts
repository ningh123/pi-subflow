/**
 * The API a workflow script is compiled against.
 *
 * A script is plain TypeScript without imports. It becomes the body of an async function, so a
 * top-level `await` and a final `return` are allowed, and everything declared here is in scope as an
 * ambient global. The compiler checks every script against this file. A snippet is checked against
 * the same file with the blocks between the `@run-only` markers removed, which leaves out the
 * subagents, the reports, the artifacts, the phases, and the holes.
 *
 * These declarations describe the host. A script never writes `declare` itself.
 */

/* @run-only:start */

/** The pending answer of one ask. Await it directly, or collect several and await them together. */
declare interface Node<T> extends PromiseLike<T> {}

/**
 * What kind of subagent `agent()` creates. The persona is settled when the subagent is created, and,
 * unless an agent definition says otherwise, every subagent works with the same tools.
 */
declare interface AgentPersona {
	/** The system prompt: the role and the standards the subagent works to. */
	system?: string;
	/** A model id as a literal, or a model declared with `model()`. Omitted: the run's subagent model. */
	model?: ModelRef | string;
	/** Lets the subagent use the MCP servers that are configured for this session. */
	mcp?: boolean;
	/** Tool calls this subagent may make during one ask. `0` or omitted: no limit of its own. */
	maxToolCalls?: number;
	/**
	 * Wall-clock time one ask of this subagent may take, retries included; when it runs out the ask
	 * fails with `BudgetExceeded`. `0` or omitted: the limit of the run.
	 */
	timeoutMs?: number;
	/**
	 * The directory the subagent works in. A relative path is taken from the working directory of the
	 * run; with `worktree` it must lie inside the workspace and is taken from the worktree. A
	 * directory that does not exist fails the run where the subagent is created.
	 */
	cwd?: string;
	/**
	 * A file the subagent writes its full report to; it then answers with a short summary. The path
	 * is taken from the directory the subagent works in. An ask whose file is missing when the
	 * subagent finishes fails with `OutputMissing`.
	 */
	outputPath?: string;
	/** Gives the subagent a git worktree of its own for the whole run; its changes are kept as a patch. */
	worktree?: boolean;
	/**
	 * Where the subagent starts: `"fresh"`, the default, from an empty conversation; `"fork"` from a
	 * copy of the conversation of this run, so it reads what happened here before its first task.
	 * The run fails the ask when the copy cannot be made.
	 */
	context?: "fresh" | "fork";
	/** A short display name for the subagent, at most 40 characters, shown where the run lists what it is doing. */
	label?: string;
}

/**
 * One subagent: a single conversation that keeps what it learned from ask to ask. Asks given to a
 * busy subagent run one after another, in the order they were made.
 */
declare interface Agent {
	/**
	 * Gives the subagent one task. With a type argument the answer is a value of that type, checked
	 * against a schema the compiler derives from it: write the type as an `interface` in the script
	 * and describe its properties with JSDoc, which the schema passes on to the subagent. Without a
	 * type argument the answer is the text of the subagent's final reply.
	 */
	ask<T = string>(instructions: string): Node<T>;
	/**
	 * Sends the subagent guidance while it works, or holds the message for its next ask, and reports
	 * which happened: "delivered", "queued", or "missed" when neither is possible. The default mode
	 * `"steer"` reaches the subagent during the turn it is on; `"follow_up"` delivers the message
	 * once that turn has ended.
	 */
	steer(message: string, mode?: "steer" | "follow_up"): Promise<"delivered" | "queued" | "missed">;
	/** Where the subagent's own git worktree lives once it has worked in one, with absolute paths; `undefined` until then. */
	readonly worktree: { path: string; branch: string; patchPath: string } | undefined;
}

/**
 * Creates a subagent. Every call starts a new, empty conversation; to keep working with one, keep
 * the value it returned. A non-empty `name` identifies the subagent for the whole run: two calls
 * must not pass the same literal name, and an amended run recognizes the work of a subagent by it.
 * A subagent without a name is fine and is told apart by where it was created.
 *
 * A name written out in the script is also a reference to the agent definition file of that name
 * (`.pi/agents/<name>.md` in the project, or `agents/<name>.md` in the agent directory). Without a
 * persona, or with a persona that has no `system`, the run does not start until that file exists: it
 * supplies the system prompt and whatever else the persona leaves out, and whatever the persona does
 * say wins over the file. A persona string, or a persona with `system`, needs no file. A name
 * computed while the run goes on, such as `judge-${i}`, names no file and takes its role from its
 * persona.
 */
declare function agent(name?: string, persona?: string | AgentPersona): Agent;

/* @run-only:end */

/**
 * A model as `model()` returns it. It cannot be constructed or written out by hand, so the only way
 * to obtain one is to call `model()`.
 */
declare class ModelRef {
	private constructor();
	private readonly brand: never;
}

/**
 * Names a model that the subagents of this run may use: a model id such as `provider/model`. The id
 * must be a string literal. To choose between models while the run is going on, choose between the
 * results of several `model()` calls.
 */
declare function model(id: string): ModelRef;

/**
 * The arguments this run was started with. For a saved workflow they were checked against the
 * `args` its metadata block declares, with defaults filled in, before the run began; every other
 * script gets `{}`. The values are unknown, so narrow them before use, for example with
 * `String(args.target)` or a `typeof` check.
 */
declare const args: Readonly<Record<string, unknown>>;

/**
 * Identifies this run. `id` is the run's own id, `resumedFrom` names the run that a resume
 * continues, and `amendedFrom` names the run that an amend revises; the last two are absent
 * otherwise. Ask text, personas, and command arguments are replayed and matched by content, so
 * keep the id out of them.
 */
declare const run: { readonly id: string; readonly resumedFrom?: string; readonly amendedFrom?: string };

/** Shows a progress message to the user in the run's monitor. */
declare function log(message: string): void;

/* @run-only:start */

/**
 * Publishes an intermediate result while the run is going on; returns nothing. Items are kept with
 * the run: a resumed run never publishes one twice. The completion notice carries up to ten of the
 * earliest items, each cut where it runs long, even when the run fails; the run record keeps them
 * all, and `workflow_run` with action `get` returns them. An item must be JSON: a plain object, an
 * array, a string, a number, a boolean, or null. Going over a cap fails the whole run: 65,536 items
 * per run, 1 MiB for one item.
 *
 * `tag` routes the item to a preset declared with `artifact.chart`, `artifact.table`,
 * `artifact.metrics`, or `artifact.board`, where the item becomes a point, a row, a tile value, or
 * a card. The tag must be a string literal that names a preset, which is a diagnostic otherwise; a
 * file or a markdown artifact cannot be tagged.
 */
declare function report(item: unknown, tag?: string): void;

/** What publishing an artifact returns: the id it was published under, and the version this call made. */
declare interface ArtifactRef {
	id: string;
	version: number;
}

/** The card metadata that every artifact kind takes. */
declare interface ArtifactOptions {
	/** The card's title; the id when omitted. Write it in the user's language. */
	title?: string;
	/** A sentence or two beside the title, when this artifact is the run's primary one. */
	description?: string;
	/** Marks the run's main deliverable. One id per run at most; once set, it stays set for later versions. */
	primary?: boolean;
}

declare interface ArtifactFileOptions extends ArtifactOptions {
	/** Replaces the content type worked out from the file's extension, such as "application/pdf". */
	contentType?: string;
}

/** One value read from a reported item. `field` is a dot path into the item, as in "timing.after". */
declare interface ArtifactField {
	field: string;
	/** The label of the column, series, or tile; the field name when omitted. */
	label?: string;
	/** Shown after the value, such as "ms". */
	unit?: string;
}

declare interface ChartSpec extends ArtifactOptions {
	/** The kind of chart; a line chart when omitted. */
	type?: "line" | "bar" | "scatter";
	/** The item field plotted along the x axis. */
	x: ArtifactField;
	/** The item field plotted along the y axis; several fields make several series. */
	y: ArtifactField | ArtifactField[];
	/** The scale of the y axis; linear when omitted. */
	scale?: "linear" | "log";
	/** A field whose value in the first item that has it is drawn as a reference line. */
	baseline?: ArtifactField;
}

declare interface TableSpec extends ArtifactOptions {
	/** The columns of the table, in order. */
	columns: ArtifactField[];
	/** The field that identifies a row: a later item with the same key replaces that row. Omitted: rows only append. */
	key?: string;
}

declare interface MetricsSpec extends ArtifactOptions {
	/** One tile per field; each shows the value of the latest item that has the field. */
	metrics: ArtifactField[];
}

declare interface BoardSpec extends ArtifactOptions {
	/** The field that identifies a card: a later item with the same key moves or updates that card. */
	key: string;
	/** The field that says which column a card is in. */
	status: string;
	/** The columns from left to right. An item whose status is not listed lands in a trailing column for the rest. */
	columns: string[];
	/** The field with the title of a card; the key when omitted. */
	cardTitle?: string;
	/** Further fields shown on each card. */
	detail?: ArtifactField[];
}

/**
 * What the user keeps from a run: cards shown beside it that remain after it has ended. Every id
 * must be a string literal in the source, 1 to 64 characters of letters, digits, `_`, `.`, or `-`,
 * and an id is used with one member only.
 *
 * - `file` and `markdown` publish content. They are async, resolve to an `ArtifactRef`, and reject
 *   in a way the script can catch: a file that is missing, a path outside the workspace, a size
 *   over the cap. The bytes are taken when the call is made; publishing an id again makes the next
 *   version and keeps the earlier ones.
 * - `chart`, `table`, `metrics`, and `board` declare a preset. They are synchronous, return
 *   nothing, and are fed by the items of `report(item, "<id>")`. Declare each once, at the top level
 *   of the script, outside every loop, callback, and branch.
 *
 * Caps: 32 ids per run, 16 versions per id, 20 MiB per file, 256 KiB per markdown, 120 characters
 * of title, and 500 of description.
 */
declare const artifact: {
	/**
	 * Publishes a file of the workspace. The path is read as `files.read` reads it, and
	 * `opts.contentType` replaces the type worked out from the extension.
	 */
	file(id: string, path: string, opts?: ArtifactFileOptions): Promise<ArtifactRef>;
	/** Publishes markdown text that the script composed. */
	markdown(id: string, content: string, opts?: ArtifactOptions): Promise<ArtifactRef>;
	/** Declares a chart that tagged items feed: each item is one point. */
	chart(id: string, spec: ChartSpec): void;
	/** Declares a table that tagged items feed: each item is one row. */
	table(id: string, spec: TableSpec): void;
	/** Declares a row of metric tiles; each tile shows the newest value it received. */
	metrics(id: string, spec: MetricsSpec): void;
	/** Declares a board that tagged items feed: each item is a card, placed by its status field. */
	board(id: string, spec: BoardSpec): void;
};

/**
 * Opens a phase: a named stretch of the steps that follow, drawn as one node of the graph the user
 * approves. It only marks presentation: nothing starts, nothing is waited for, and nothing is
 * returned. Every run script needs at least one marker. The name must be a non-empty string
 * literal and the call a statement of its own. A marker covers the steps from it to the end of the
 * block it stands in, nested blocks and helper functions included; markers that share a name are
 * one phase. Each phase must own at least one `ask` or `world.run`.
 */
declare function phase(name: string): void;

/**
 * A typed gap: code that is written later, once an earlier step has learned enough. When the run
 * reaches an unfilled hole, that branch waits for the fill while the rest of the run goes on. The
 * notice that asks for the fill shows `prompt`, so it may interpolate the values the decision needs.
 *
 * `T` must be given explicitly. The name is a string literal of at most 128 characters, distinct
 * from every other hole and from every phase. The call is awaited where it stands, as in
 * `const value = await hole<T>(…)` or `return await hole<T>(…)`, and never inside the callback of
 * an array method.
 *
 * A fill becomes the third argument: an async function that runs where the hole stands, sees the
 * bindings that are in scope there, and returns the value of the hole. The type argument stays.
 */
declare function hole<T>(name: string, prompt?: string): Promise<T>;
declare function hole<T>(name: string, prompt: string, body: () => Promise<T>): Promise<T>;

/* @run-only:end */

/** One matching line, as `files.grep` returns it. */
declare interface GrepMatch {
	/** The path of the file, relative to the workspace. */
	path: string;
	/** The number of the line, starting at 1. */
	line: number;
	/** The whole text of the line. */
	text: string;
}

/**
 * Read-only views of the workspace. Each answer is recorded, so a resumed run gets the same answer
 * back instead of reading the file again. Nothing here writes: writing is a subagent's job. A path
 * is resolved inside the workspace, and one that leads outside rejects.
 */
declare const files: {
	/** The workspace-relative paths that match a glob, sorted. Over 2000 files, the call rejects. */
	glob(pattern: string): Promise<string[]>;
	/** The text of one workspace file, read as UTF-8. Over 1 MiB, the call rejects. */
	read(path: string): Promise<string>;
	/**
	 * Searches file contents with a JavaScript regular expression, tested against each line, so `^`
	 * and `$` are the ends of a line. An optional glob narrows the paths, such as "*.ts" or "src/**";
	 * without one every file is searched except a dot file, which a glob has to name. Returns one
	 * entry per matching line. Over 2000 matches or 256 KiB of results, the call rejects.
	 */
	grep(pattern: string, glob?: string): Promise<GrepMatch[]>;
};

/** The state of the working tree, as `git.status()` returns it. */
declare interface GitStatus {
	/** The branch that is checked out; absent when HEAD is detached. */
	branch?: string;
	/** True when nothing is staged, modified, or untracked. */
	clean: boolean;
	/** The workspace-relative paths staged for the next commit. */
	staged: string[];
	/** The workspace-relative paths modified in the working tree but not staged. */
	unstaged: string[];
	/** The paths git does not track, honouring .gitignore. */
	untracked: string[];
}

/** One commit, as `git.log()` returns it. */
declare interface GitCommit {
	/** The full hash of the commit. */
	hash: string;
	/** The first line of the commit message. */
	subject: string;
	/** The name of the author. */
	author: string;
	/** The date of the author, in ISO 8601. */
	date: string;
}

/**
 * Read-only views of git, recorded like the calls of `files` so that a resumed run gets the same
 * answer back; no call here can write. A base names a single ref, never a range with "..". Paths
 * are workspace-relative, and changes outside the workspace are left out; only `git.log` looks at
 * the whole repository. A result over its cap rejects instead of being cut: `diff` at 512 KiB and
 * `log` at 100 commits. Outside a repository, or without git, every call rejects in a way the
 * script can catch.
 */
declare const git: {
	/**
	 * The workspace-relative paths that changed. Without a base: the files modified since HEAD and
	 * the untracked files. With a base ref: the tracked files whose current state differs from that
	 * ref, uncommitted edits included and untracked files not.
	 */
	changedFiles(base?: string): Promise<string[]>;
	/** The unified diff against a base (HEAD by default), for the whole workspace or for one workspace-relative path. */
	diff(base?: string, path?: string): Promise<string>;
	/** The state of the working tree, for the workspace. */
	status(): Promise<GitStatus>;
	/** The latest commits, newest first. 20 by default and 100 at most. */
	log(count?: number): Promise<GitCommit[]>;
};

/** How one command ended, whatever its exit code was. */
declare interface WorldRunResult {
	/** The exit code. A code other than 0 is an ordinary result to branch on. */
	exitCode: number;
	/** What the process wrote to stdout, as UTF-8 text shaped by `opts.output`. */
	stdout: string;
	/** What the process wrote to stderr, as UTF-8 text shaped by `opts.output`. */
	stderr: string;
}

/**
 * Runs a command. Each call runs once and its result is recorded: a resumed run reuses that result
 * instead of running the command again. The promise resolves for every exit code, a nonzero one
 * included; it rejects, in a way the script can catch, when the process cannot be started or when
 * it times out, after 300000 ms unless `timeoutMs` says otherwise. A command that times out is
 * ended together with the processes it started.
 *
 * `cmd` must be a string literal, so that the commands of the script can be listed for the user's
 * approval; put values known only while the run is going on into `args`, never into the command.
 * The command runs with a fixed argument vector and no shell: there are no pipes, redirects, or
 * expansions. The working directory is the workspace.
 *
 * `opts.output` shapes both streams: `"full"` (the default) rejects over 16 MiB, `"discard"` gives
 * empty strings, and `{ tail: n }` keeps the last `n` bytes. None of them limits what the process
 * prints.
 */
declare const world: {
	run(
		cmd: string,
		args?: string[],
		opts?: { timeoutMs?: number; output?: "full" | "discard" | { tail: number } },
	): Promise<WorldRunResult>;
};

/**
 * A stream of typed items between two stages of the script: one stage sends and another drains it
 * with `for await`. An item never waits for room and the order never changes; each item goes to
 * exactly one receiver.
 */
declare interface Channel<T> extends AsyncIterable<T> {
	/** Puts one item into the stream and returns at once. After `close()`, it throws ChannelClosed. */
	send(item: T): void;
	/**
	 * Ends the stream: the receivers get what is left, and then their loops end. Calling it again
	 * does nothing. A channel that nobody closes fails the run as ChannelDeadlock once nothing in
	 * flight could send to it any more; the message names the channel.
	 */
	close(): void;
}

/**
 * Makes a channel. `name` only labels the message of a deadlock; it is not an identity. A receiver
 * on an empty, open channel waits for a send or for the close.
 */
declare function channel<T>(name?: string): Channel<T>;

/**
 * Runs an async block as a stage of its own. It starts at once rather than when awaited, and the
 * call returns its promise.
 */
declare function future<T>(body: () => Promise<T>): Promise<T>;
