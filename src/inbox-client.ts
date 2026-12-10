import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const DATA_MARKERS = [
	"history",
	"sessions",
	"drafts",
	"inbox",
	"claude-code-mod",
	"install-flags.json",
];
const CALL_TIMEOUT_MS = 30_000;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const DATA_DIR_ENV = "PLANNOTATOR_DATA_DIR";

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** Resolve Plannotator's legacy-first data directory, including its stray-folder exception. */
export async function inboxDataDir(
	env: NodeJS.ProcessEnv = process.env
): Promise<string> {
	const home = homedir();
	const override = env.PLANNOTATOR_DATA_DIR?.trim();
	if (override) {
		if (override === "~") {
			return home;
		}
		return resolve(
			override.startsWith("~/") ? join(home, override.slice(2)) : override
		);
	}
	const legacy = join(home, ".plannotator");
	const xdg = env.XDG_DATA_HOME;
	if (!(xdg && isAbsolute(xdg))) {
		return legacy;
	}
	const alternate = join(xdg, "plannotator");
	const holdsData = async (directory: string) =>
		(
			await Promise.all(
				DATA_MARKERS.map((name) => exists(join(directory, name)))
			)
		).some(Boolean);
	if (
		!(await exists(legacy)) ||
		(!(await holdsData(legacy)) && (await holdsData(alternate)))
	) {
		return alternate;
	}
	return legacy;
}

/** Never start an Inbox the person has not turned on. */
export async function inboxEnabled(dataDir: string): Promise<boolean> {
	const mark = join(dataDir, "inbox", "turned-on");
	try {
		const parsed: unknown = JSON.parse(await readFile(mark, "utf8"));
		return !(
			parsed &&
			typeof parsed === "object" &&
			"on" in parsed &&
			parsed.on === false
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return true;
		}
		try {
			return (await stat(join(dataDir, "inbox", "inbox.json"))).isFile();
		} catch {
			return false;
		}
	}
}

/** Run a supported Inbox CLI action without exposing another model tool. */
export function inboxCall(
	session: string,
	action: string,
	args: Record<string, unknown>,
	dataDir: string
): Promise<unknown> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[DATA_DIR_ENV]: dataDir,
	};
	env.PI_SESSION_ID = undefined;
	env.PLANNOTATOR_SESSION_PROJECT = undefined;
	return new Promise((resolveCall, reject) => {
		const child = spawn(
			"plannotator",
			["inbox", "call", "--session", session, action, "-"],
			{ env, stdio: ["pipe", "pipe", "pipe"] }
		);
		const chunks: Buffer[] = [];
		const errors: Buffer[] = [];
		let size = 0;
		const timer = setTimeout(() => child.kill(), CALL_TIMEOUT_MS);
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_RESULT_BYTES) {
				child.kill();
			} else {
				chunks.push(chunk);
			}
		});
		child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code !== 0 || size > MAX_RESULT_BYTES) {
				reject(
					new Error(
						`Inbox ${action} failed: ${Buffer.concat(errors).toString("utf8").slice(0, 1000)}`
					)
				);
				return;
			}
			try {
				resolveCall(
					JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
				);
			} catch {
				reject(new Error(`Inbox ${action} returned invalid JSON`));
			}
		});
		child.stdin.on("error", () => {
			/* An exit closes stdin before the write completes. */
		});
		child.stdin.end(JSON.stringify(args));
	});
}
