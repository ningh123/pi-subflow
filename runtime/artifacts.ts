/**
 * The artifact store of a run: what a workflow script publishes for the user with `artifact.file`
 * and `artifact.markdown`.
 *
 * Everything lives under `<runDir>/artifacts/<id>/`. Version `n` of an artifact is the file
 * `v<n>.<ext>`, `v<n>.md` for markdown, beside a `v<n>.meta.json` that says what it is. The store
 * keeps no state of its own: a resumed run, the terminal, and retention all read the files, so
 * `list()` is the directory and nothing else. Every failure rejects with an `ArtifactError` whose
 * message names the cap or the file it is about.
 */

import { randomBytes } from "node:crypto";
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

import { writeFileAtomic } from "../store/fs.ts";
import type { ArtifactRecord } from "../types.ts";
import { resolveInside } from "./world.ts";

/** The most artifacts a run may publish. */
const MAX_IDS = 32;
/** The most versions one artifact may have. */
const MAX_VERSIONS = 16;
/** The largest file published with `artifact.file`. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The largest document published with `artifact.markdown`. */
const MAX_MARKDOWN_BYTES = 256 * 1024;
const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;

/** An artifact id, which becomes a directory name: the rule the analyzer applies to a literal id. */
const ID = /^[A-Za-z0-9_.-]{1,64}$/;
/** The data file of a version; its extension is short and plain, or absent. */
const DATA_FILE = /^v(\d+)(?:\.[a-z0-9]{1,16})?$/;
const META_FILE = /^v(\d+)\.meta\.json$/;
const ARTIFACTS_DIRECTORY = "artifacts";
const KIB = 1024;
const MIB = 1024 * 1024;

/** An artifact could not be published or read: a cap was reached, the id is invalid, or the file is missing or outside the workspace. */
export class ArtifactError extends Error {
	readonly code = "ArtifactError";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ArtifactError";
	}
}

/** What a script passes to `artifact.file` or `artifact.markdown`. */
export interface ArtifactOptions {
	/** The card title; the id when omitted. */
	title?: string;
	/** A sentence or two, shown beside the title when the artifact is the run's primary. */
	description?: string;
	/** The run's deliverable. At most one id per run, and once set it stays set for the later versions of that id. */
	primary?: boolean;
	/** For a file: replaces the content type worked out from its extension. It is kept with the metadata of the version. */
	contentType?: string;
}

/** The version a publication minted, as the facade returns it. */
export interface ArtifactRef {
	id: string;
	version: number;
}

export interface ArtifactStore {
	/** Copy a workspace file into the run as the next version of the artifact. */
	publishFile(id: string, path: string, opts?: ArtifactOptions): Promise<ArtifactRef>;
	/** Write markdown text into the run as the next version of the artifact. */
	publishMarkdown(id: string, content: string, opts?: ArtifactOptions): Promise<ArtifactRef>;
	/** The latest version of every artifact, by id. */
	list(): ArtifactRecord[];
}

type ArtifactKind = "file" | "markdown";

/** What `v<n>.meta.json` holds. `path` is relative to the run directory. */
interface StoredMeta {
	id: string;
	kind: ArtifactKind;
	title: string;
	description?: string;
	primary: boolean;
	contentType?: string;
	version: number;
	path: string;
}

interface Version {
	version: number;
	/** Absent when the data file was written but the metadata was not, which an interrupted publication leaves behind. */
	meta?: StoredMeta;
}

interface ArtifactFiles {
	id: string;
	versions: Version[];
}

/** Open the artifact store of the run in `runDir`, which publishes files of `workspace`. */
export function createArtifactStore(runDir: string, workspace: string): ArtifactStore {
	const root = join(runDir, ARTIFACTS_DIRECTORY);
	// Publications run one at a time: two that start together would otherwise both mint the same version.
	let queue: Promise<unknown> = Promise.resolve();

	/** Run `task` once every publication queued before it has settled, successfully or not. */
	function exclusive<T>(task: () => Promise<T>): Promise<T> {
		const result = queue.then(task, task);
		queue = result.catch(() => undefined);
		return result;
	}

	/** The size of the workspace file at `source`, after checking that it is a regular file. */
	async function measure(source: string, path: string): Promise<number> {
		try {
			const stats = await stat(source);
			if (!stats.isFile()) {
				throw new ArtifactError(`${quote(path)} is not a regular file`);
			}
			return stats.size;
		} catch (error) {
			if (error instanceof ArtifactError) {
				throw error;
			}
			if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
				throw new ArtifactError(`file does not exist: ${quote(path)}`, { cause: error });
			}
			throw new ArtifactError(`file cannot be read: ${quote(path)}: ${errorMessage(error)}`, { cause: error });
		}
	}

	/** Write the next version of an artifact: its data file first, its metadata after it. */
	async function publish(
		id: string,
		kind: ArtifactKind,
		options: ArtifactOptions,
		extension: string,
		write: (temporary: string) => Promise<void>,
	): Promise<ArtifactRef> {
		const artifacts = readArtifacts();
		const versions = artifacts.find((artifact) => artifact.id === id)?.versions ?? [];
		const latest = latestMeta(versions);
		const others = artifacts.filter((artifact) => artifact.id !== id);

		// Every refusal comes before anything is written, so a refused first publication leaves no empty directory behind.
		// Two ids that differ only in the case of their letters share one directory where the file system folds case, and
		// the publication under the folded id would overwrite the versions of the other, its metadata included.
		const folded = others.find((artifact) => artifact.id.toLowerCase() === id.toLowerCase());
		if (folded !== undefined) {
			throw new ArtifactError(
				`${quote(id)} differs from the published ${quote(folded.id)} only in the case of its letters, and the two would share one artifact directory`,
			);
		}
		if (versions.length >= MAX_VERSIONS) {
			throw new ArtifactError(`${quote(id)} already has ${MAX_VERSIONS} versions, the cap for one artifact`);
		}
		if (versions.length === 0 && others.length >= MAX_IDS) {
			throw new ArtifactError(`the run already publishes ${MAX_IDS} artifacts, the cap for one run`);
		}
		if (latest !== undefined && latest.kind !== kind) {
			throw new ArtifactError(`${quote(id)} is published as a ${latest.kind} artifact; an id keeps one kind`);
		}
		if (options.primary === true && latest?.primary !== true) {
			const primary = others.find((artifact) => latestMeta(artifact.versions)?.primary === true);
			if (primary !== undefined) {
				throw new ArtifactError(`${quote(primary.id)} is already the primary artifact of the run; at most one id is the primary`);
			}
		}

		const version = (versions.at(-1)?.version ?? 0) + 1;
		const meta: StoredMeta = {
			id,
			kind,
			title: options.title ?? id,
			...(options.description === undefined ? {} : { description: options.description }),
			...(kind === "file" && options.contentType !== undefined ? { contentType: options.contentType } : {}),
			// Once an artifact is the primary it stays so, whatever a later version asks for.
			primary: options.primary === true || latest?.primary === true,
			version,
			path: `${ARTIFACTS_DIRECTORY}/${id}/v${version}${extension}`,
		};

		const directory = join(root, id);
		const target = join(directory, `v${version}${extension}`);
		const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		try {
			await mkdir(directory, { recursive: true });
			await write(temporary);
			await rename(temporary, target);
			await writeFileAtomic(join(directory, `v${version}.meta.json`), `${JSON.stringify(meta, null, "\t")}\n`);
		} catch (error) {
			// The failure to write is the error to report; a temporary file left behind is read by nobody.
			await rm(temporary, { force: true }).catch(() => undefined);
			if (error instanceof ArtifactError) {
				throw error;
			}
			throw new ArtifactError(`cannot write version ${version} of ${quote(id)}: ${errorMessage(error)}`, {
				cause: error,
			});
		}
		return { id, version };
	}

	/** Every artifact directory that holds a version, by id, read from the files alone. */
	function readArtifacts(): ArtifactFiles[] {
		let entries: Dirent[];
		try {
			entries = readdirSync(root, { withFileTypes: true });
		} catch (error) {
			if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
				return [];
			}
			throw new ArtifactError(`cannot read the artifacts of the run: ${errorMessage(error)}`, { cause: error });
		}
		const artifacts: ArtifactFiles[] = [];
		// A directory with a name that is not an id, or a file, is not an artifact and is left alone.
		for (const entry of entries) {
			const name = entry.name;
			if (!entry.isDirectory() || !ID.test(name) || name === "." || name === "..") {
				continue;
			}
			const versions = readVersions(join(root, name));
			if (versions.length > 0) {
				artifacts.push({ id: name, versions });
			}
		}
		return artifacts;
	}

	function readVersions(directory: string): Version[] {
		let names: string[];
		try {
			names = readdirSync(directory);
		} catch (error) {
			throw new ArtifactError(`cannot read ${quote(directory)}: ${errorMessage(error)}`, { cause: error });
		}
		const versions = new Map<number, Version>();
		for (const name of names) {
			const data = DATA_FILE.exec(name);
			const meta = data === null ? META_FILE.exec(name) : null;
			if (data === null && meta === null) {
				continue;
			}
			const version = Number((data ?? meta)?.[1]);
			const entry: Version = versions.get(version) ?? { version };
			if (meta !== null) {
				entry.meta = readMeta(join(directory, name));
			}
			versions.set(version, entry);
		}
		return [...versions.values()].sort((left, right) => left.version - right.version);
	}

	function readMeta(path: string): StoredMeta {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			throw new ArtifactError(`cannot read ${quote(path)}: ${errorMessage(error)}`, { cause: error });
		}
		const meta = parsed as Partial<StoredMeta> | null;
		const valid =
			meta !== null &&
			typeof meta.id === "string" &&
			(meta.kind === "file" || meta.kind === "markdown") &&
			typeof meta.title === "string" &&
			typeof meta.primary === "boolean" &&
			typeof meta.version === "number" &&
			typeof meta.path === "string" &&
			(meta.description === undefined || typeof meta.description === "string");
		if (!valid) {
			throw new ArtifactError(`${quote(path)} is not the metadata of an artifact version`);
		}
		return meta as StoredMeta;
	}

	return {
		publishFile: (id, path, opts) =>
			exclusive(async () => {
				const options = checkOptions(opts);
				const name = validateId(id);
				let source: string;
				try {
					source = resolveInside(workspace, path);
				} catch (error) {
					throw new ArtifactError(errorMessage(error), { cause: error });
				}
				const size = await measure(source, path);
				if (size > MAX_FILE_BYTES) {
					throw new ArtifactError(
						`${quote(path)} is ${formatSize(size)}, over the cap of ${formatSize(MAX_FILE_BYTES)} for an artifact file`,
					);
				}
				return publish(name, "file", options, extensionOf(path), async (temporary) => {
					await copyFile(source, temporary);
					// The file may have grown between being measured and being copied.
					const copied = (await stat(temporary)).size;
					if (copied > MAX_FILE_BYTES) {
						throw new ArtifactError(
							`${quote(path)} grew to ${formatSize(copied)}, over the cap of ${formatSize(MAX_FILE_BYTES)} for an artifact file, while it was copied`,
						);
					}
				});
			}),

		publishMarkdown: (id, content, opts) =>
			exclusive(async () => {
				const options = checkOptions(opts);
				const name = validateId(id);
				if (typeof content !== "string") {
					throw new ArtifactError(`markdown content must be a string, not ${typeof content}`);
				}
				const size = Buffer.byteLength(content, "utf8");
				if (size > MAX_MARKDOWN_BYTES) {
					throw new ArtifactError(
						`markdown content is ${formatSize(size)}, over the cap of ${formatSize(MAX_MARKDOWN_BYTES)} for a markdown artifact`,
					);
				}
				return publish(name, "markdown", options, ".md", (temporary) => writeFile(temporary, content, "utf8"));
			}),

		list: () => {
			const records: ArtifactRecord[] = [];
			for (const { id, versions } of readArtifacts()) {
				const meta = latestMeta(versions);
				if (meta === undefined) {
					continue;
				}
				records.push({
					id,
					kind: meta.kind,
					title: meta.title,
					version: meta.version,
					path: meta.path,
					primary: meta.primary,
					items: [],
				});
			}
			return records.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
		},
	};
}

/** The metadata of the latest version that has one. */
function latestMeta(versions: Version[]): StoredMeta | undefined {
	for (let index = versions.length - 1; index >= 0; index--) {
		const meta = versions[index]?.meta;
		if (meta !== undefined) {
			return meta;
		}
	}
	return undefined;
}

function validateId(id: string): string {
	// The id is a directory name and part of a path the terminal may open, so "." and ".." are refused as well.
	if (typeof id !== "string" || !ID.test(id) || id === "." || id === "..") {
		throw new ArtifactError(`artifact id must be 1 to 64 characters of letters, digits, ".", "_", or "-", not ${describe(id)}`);
	}
	return id;
}

function checkOptions(opts: ArtifactOptions | undefined): ArtifactOptions {
	const { title, description, primary, contentType } = opts ?? {};
	if (title !== undefined && (typeof title !== "string" || title.length > MAX_TITLE_LENGTH)) {
		throw new ArtifactError(`the title of an artifact must be a string of at most ${MAX_TITLE_LENGTH} characters`);
	}
	if (description !== undefined && (typeof description !== "string" || description.length > MAX_DESCRIPTION_LENGTH)) {
		throw new ArtifactError(`the description of an artifact must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`);
	}
	if (primary !== undefined && typeof primary !== "boolean") {
		throw new ArtifactError(`primary must be true or false, not ${describe(primary)}`);
	}
	if (contentType !== undefined && (typeof contentType !== "string" || contentType === "")) {
		throw new ArtifactError(`contentType must be a non-empty string, not ${describe(contentType)}`);
	}
	return { title, description, primary, contentType };
}

/** The extension of a file name, lowercased, when it is short and plain; a file without such an extension gives a version without one. */
function extensionOf(path: string): string {
	const extension = extname(path).slice(1).toLowerCase();
	return /^[a-z0-9]{1,16}$/.test(extension) ? `.${extension}` : "";
}

function formatSize(bytes: number): string {
	return bytes % MIB === 0 ? `${bytes / MIB} MiB` : bytes % KIB === 0 ? `${bytes / KIB} KiB` : `${bytes} bytes`;
}

function quote(value: string): string {
	return JSON.stringify(value);
}

function describe(value: unknown): string {
	return typeof value === "string" ? quote(value) : typeof value;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : undefined;
}
