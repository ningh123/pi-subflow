/**
 * Draft files: the script of an inline `workflow` call, kept in the project so that the user can
 * read it in the confirmation and the main agent can amend it and fill its holes.
 *
 * A draft is written once, under the name `store/paths.ts` computes for it, and never replaced
 * here. A run that splices a fill into its script rewrites its own draft in place, which is the run's atomic write and not a new draft.
 */

import { randomBytes } from "node:crypto";
import { link, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import { ensureDir, readText } from "./fs.ts";
import { draftPath } from "./paths.ts";

/**
 * Writes the draft of an inline script: `<slug of name>-<id>.workflow.ts` in `dir`, the drafts
 * directory of a project, which is made when it is not there. Returns the path of the file.
 *
 * A file that stands at that path already is never replaced: the call rejects and names the file.
 * The whole script is written to a temporary file first, and a hard link gives it the draft's name:
 * a reader sees either no draft or the whole one, and `link` refuses to replace one that is there.
 * The check and the creation are one step, so two drafts written at the same moment cannot both
 * succeed, and no temporary file is left behind.
 *
 * @throws An `Error` when the id is not a single name or when a file is there already; what `fs`
 *   reports when the directory or the file cannot be written.
 */
export async function writeDraft(dir: string, name: string, id: string, text: string): Promise<string> {
	const path = draftPath(dir, name, id);
	await ensureDir(dir);
	const temporary = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		const handle = await open(temporary, "wx");
		try {
			await handle.writeFile(text, "utf8");
		} finally {
			await handle.close();
		}
		try {
			await link(temporary, path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(`A draft is already at ${path}; a draft is never overwritten.`, { cause: error });
			}
			throw error;
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => undefined);
	}
	return path;
}

/** The text of the draft at `path`, or `undefined` when there is no file by that name. */
export async function readDraft(path: string): Promise<string | undefined> {
	return readText(path);
}
