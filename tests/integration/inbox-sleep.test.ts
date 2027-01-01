import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

describe("Plannotator Inbox integration", {
	skip:
		process.env.ASK_INBOX_TEST !== "1" &&
		"Set ASK_INBOX_TEST=1 with the required external tools installed",
}, () => {
	const exec = promisify(execFile);
	const extension = fileURLToPath(
		new URL("../../src/index.ts", import.meta.url)
	);
	const driver = fileURLToPath(
		new URL("./fixtures/inbox-sleep-driver.ts", import.meta.url)
	);
	const pi = fileURLToPath(
		new URL("../../node_modules/.bin/pi", import.meta.url)
	);
	const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 100));

	async function until<T>(
		label: string,
		probe: () => Promise<T | undefined>
	): Promise<T> {
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const value = await probe();
			if (value !== undefined) {
				return value;
			}
			await pause();
		}
		throw new Error(`Timed out waiting for ${label}`);
	}

	interface InboxRow {
		subject: string;
		// biome-ignore lint/style/useNamingConvention: Inbox wire field.
		thread_id: string;
	}
	interface InboxThread {
		messages: { questions?: { prompt: string }[] }[];
		// biome-ignore lint/style/useNamingConvention: Inbox wire field.
		resolved_at: string | null;
	}

	// This uses a dedicated HC_SESSION, HOME, XDG runtime, Pi agent directory and Inbox.
	// It never sends a model prompt and controls only the terminal it creates.
	test("Herdr sleep withdraws an open question and wake reposts the recovered form", {
		timeout: 120_000,
	}, async () => {
		const root = await mkdtemp(join(tmpdir(), "ask-inbox-sleep-"));
		const dataDir = join(root, "data");
		const coreSession = `test-${process.pid}`;
		const env: NodeJS.ProcessEnv = Object.fromEntries([
			["HOME", root],
			["PATH", process.env.PATH],
			["LANG", "C.UTF-8"],
			["TMPDIR", root],
			["HC_SESSION", coreSession],
			["XDG_RUNTIME_DIR", join(root, "runtime")],
			["XDG_CONFIG_HOME", join(root, "config")],
			["XDG_STATE_HOME", join(root, "state")],
			["PI_CODING_AGENT_DIR", join(root, "pi-agent")],
			["PI_OFFLINE", "1"],
			["PLANNOTATOR_DATA_DIR", dataDir],
			["PLANNOTATOR_TEST_SANDBOX", root],
			["PLANNOTATOR_INBOX_CONNECT", "0"],
			["PLANNOTATOR_INBOX_TAILSCALE", "0"],
			["ASK_INBOX_TEST_DIR", dataDir],
			["ASK_INBOX_SLEEP_ROOT", root],
		]);
		assert(coreSession.startsWith("test-"));
		assert(root.startsWith("/tmp/"));
		await mkdir(join(dataDir, "inbox"), { recursive: true });
		await mkdir(env.XDG_RUNTIME_DIR as string, {
			recursive: true,
			mode: 0o700,
		});
		await writeFile(
			join(dataDir, "inbox", "turned-on"),
			'{"on":true,"by":"test"}'
		);
		let inboxStarted = false;
		let address: string | undefined;
		const hc = async (...args: string[]) => {
			const result = await exec("circus", ["--json", ...args], {
				env,
				timeout: 15_000,
			});
			return JSON.parse(result.stdout);
		};
		const thread = async (id: string): Promise<InboxThread> => {
			const record = JSON.parse(
				await readFile(join(dataDir, "inbox", "inbox.json"), "utf8")
			) as { port: number };
			const response = await fetch(
				`http://127.0.0.1:${record.port}/api/inbox/threads/${id}`
			);
			assert.equal(response.ok, true);
			return ((await response.json()) as { thread: InboxThread }).thread;
		};
		const visible = async (): Promise<InboxRow | undefined> => {
			const record = JSON.parse(
				await readFile(join(dataDir, "inbox", "inbox.json"), "utf8")
			) as { port: number };
			const response = await fetch(
				`http://127.0.0.1:${record.port}/api/inbox/threads?archived=exclude`
			);
			assert.equal(response.ok, true);
			const listing = (await response.json()) as {
				sections: { threads: InboxRow[] }[];
			};
			const matches = listing.sections
				.flatMap((section) => section.threads)
				.filter((row) => row.subject === "sleep-recovery");
			assert(
				matches.length <= 1,
				"A pending form must have only one open card"
			);
			return matches[0];
		};
		try {
			await exec("plannotator", ["inbox", "--background"], {
				env,
				timeout: 30_000,
			});
			inboxStarted = true;
			const common = [
				"--no-extensions",
				"--no-mcp",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-context-files",
				"--offline",
				"-e",
				extension,
				"-e",
				driver,
			];
			const assignments = Object.entries(env)
				.filter(
					(entry): entry is [string, string] => typeof entry[1] === "string"
				)
				.map(([key, value]) => `${key}=${value}`);
			const launched = (await hc(
				"run",
				"--bg",
				"--no-parent",
				"--no-notify",
				"--cwd",
				root,
				"/usr/bin/env",
				...assignments,
				pi,
				...common
			)) as { address: string };
			address = launched.address;
			assert(address, "The isolated Herdr core did not return a terminal");
			const first = await until("initial Pi session", async () => {
				try {
					return JSON.parse(
						await readFile(join(root, "ready.json"), "utf8")
					) as {
						pid: number;
					};
				} catch {
					return;
				}
			});
			await hc("keys", address, "--", ...Array.from("/inbox-sleep-start"));
			await hc("keys", address, "enter");
			const seed = await until("persisted pending question", async () => {
				try {
					return JSON.parse(
						await readFile(join(root, "seed.json"), "utf8")
					) as {
						session: string;
						receipt: { requestId: string; status: string };
					};
				} catch {
					return;
				}
			});
			assert.equal(seed.receipt.status, "queued");
			assert(seed.session.startsWith(`${root}/`));
			const journal = await readFile(seed.session, "utf8");
			assert(
				journal.includes('"customType":"ask:queued"'),
				"Question was not persisted before sleep"
			);
			const original = await until("original Inbox card", visible);
			assert.equal(
				(await thread(original.thread_id)).messages[0].questions?.[0].prompt,
				"Keep the pending question while asleep?"
			);
			// The pending form is deferred, not answered, so Herdr may sleep an idle tab.
			await until("question panel", async () => {
				const { stdout } = await exec(
					"circus",
					["read", address as string, "--lines", "0"],
					{ env, timeout: 5000 }
				);
				return stdout.includes("Keep the pending question while asleep?")
					? true
					: undefined;
			});
			await hc("keys", address, "esc");
			await until("idle deferred form", async () => {
				const current = (await hc("get", address as string)) as {
					status?: { state: string } | null;
				};
				return current.status?.state === "idle" ||
					current.status?.state === "done"
					? true
					: undefined;
			});
			await hc(
				"keep",
				address,
				"--",
				"/usr/bin/env",
				...assignments,
				pi,
				...common,
				"--session",
				seed.session
			);
			await hc("sleep", address);
			await until("Herdr sleeping", async () =>
				((await hc("get", address as string)) as { state: string }).state ===
				"asleep"
					? true
					: undefined
			);
			await until("old card withdrawal", async () =>
				(await thread(original.thread_id)).resolved_at ? true : undefined
			);
			assert.equal(
				await visible(),
				undefined,
				"The sleeping agent still has an open Inbox card"
			);
			await hc("wake", address);
			await until("new Pi process", async () => {
				const current = JSON.parse(
					await readFile(join(root, "ready.json"), "utf8")
				) as { pid: number };
				return current.pid === first.pid ? undefined : current;
			});
			const recovered = await until("recovered Inbox card", visible);
			assert.notEqual(recovered.thread_id, original.thread_id);
			assert.equal(
				(await thread(recovered.thread_id)).messages[0].questions?.[0].prompt,
				"Keep the pending question while asleep?"
			);
		} catch (error) {
			const screen = address
				? await exec("circus", ["read", address, "--lines", "60"], {
						env,
						timeout: 5000,
					})
						.then((result) => result.stdout)
						.catch(() => "(no Herdr screen)")
				: "(no Herdr terminal)";
			const mirror = await readFile(
				join(dataDir, "inbox", "pi-agent-ask.log"),
				"utf8"
			).catch(() => "(no mirror log)");
			const daemon = await readFile(
				join(dataDir, "inbox", "inbox.log"),
				"utf8"
			).catch(() => "(no Inbox log)");
			throw new Error(
				`Herdr sleep fixture failed.\nScreen: ${screen}\nMirror: ${mirror}\nInbox: ${daemon}`,
				{ cause: error }
			);
		} finally {
			if (address) {
				await hc("kill", address).catch(() => undefined);
				await hc("rm", address).catch(() => undefined);
			}
			// This core lives only in the dedicated test HC_SESSION and scratch HOME.
			await hc("server", "stop").catch(() => undefined);
			if (inboxStarted) {
				await exec("plannotator", ["inbox", "stop"], { env, timeout: 30_000 });
			}
			await rm(root, { recursive: true, force: true });
		}
	});
});
