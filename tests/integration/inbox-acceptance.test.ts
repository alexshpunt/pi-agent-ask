import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	assistantMessage,
	getToolExecution,
	getToolExecutionDetails,
	getToolExecutions,
	PiIntegrationTest,
	testArtifactsDir,
	text,
	toolCall,
} from "pi-coding-agent-test";
import { ASK_COMPLETED_ENTRY } from "../../src/background-ask-state.ts";
import type { AskResult } from "../../src/types.ts";

describe("Plannotator Inbox integration", {
	skip:
		process.env.ASK_INBOX_TEST !== "1" &&
		"Set ASK_INBOX_TEST=1 with the required external tools installed",
}, () => {
	const execFile = promisify(execFileCallback);
	const extension = fileURLToPath(
		new URL("../../src/index.ts", import.meta.url)
	);
	const piCommand = fileURLToPath(
		new URL("../../node_modules/.bin/pi", import.meta.url)
	);
	const driver = fileURLToPath(
		new URL("./fixtures/inbox-driver.ts", import.meta.url)
	);
	const call = (id: string, name: string, args: Record<string, unknown>) =>
		assistantMessage(
			[
				toolCall({
					id,
					name,
					arguments: args,
					chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
				}),
			],
			{ stopReason: "toolUse" }
		);
	const form = (title: string, background = false) => ({
		title,
		background,
		questions: [
			{
				id: title,
				prompt: `Choose ${title}?`,
				context: `Context for ${title}.`,
				options: [
					{ value: "terminal", label: "Terminal option" },
					{
						value: "inbox",
						label: "Inbox option",
						description: "Selected through the Inbox",
						recommended: true,
					},
				],
			},
		],
	});

	/** A dedicated Plannotator daemon and data dir: no command can reach the person's Inbox. */
	async function isolatedInbox<T>(
		run: (fixture: {
			root: string;
			dataDir: string;
			env: NodeJS.ProcessEnv;
		}) => Promise<T>
	): Promise<T> {
		const root = await mkdtemp(join(tmpdir(), "ask-inbox-pi-"));
		const dataDir = join(root, "data");
		const env = Object.fromEntries([
			["HOME", root],
			["PLANNOTATOR_DATA_DIR", dataDir],
			["PLANNOTATOR_TEST_SANDBOX", root],
			["PLANNOTATOR_INBOX_CONNECT", "0"],
			["PLANNOTATOR_INBOX_TAILSCALE", "0"],
			["ASK_INBOX_TEST_DIR", dataDir],
		]);
		const processEnvironment = { ...process.env, ...env };
		let started = false;
		try {
			await mkdir(join(dataDir, "inbox"), { recursive: true });
			await writeFile(
				join(dataDir, "inbox", "turned-on"),
				JSON.stringify({ on: true, by: "test" })
			);
			await execFile("plannotator", ["inbox", "--background"], {
				env: processEnvironment,
				timeout: 30_000,
			});
			started = true;
			return await run({ root, dataDir, env });
		} catch (error) {
			const log = await readFile(
				join(dataDir, "inbox", "inbox.log"),
				"utf8"
			).catch(() => "(Inbox log unavailable)");
			const driverError = await readFile(
				join(dataDir, "driver-error.txt"),
				"utf8"
			).catch(() => "(no driver error)");
			const mirrorLog = await readFile(
				join(dataDir, "inbox", "pi-agent-ask.log"),
				"utf8"
			).catch(() => "(no mirror log)");
			throw new Error(
				`Private Inbox fixture failed; daemon log:\n${log}\nDriver: ${driverError}\nMirror: ${mirrorLog}`,
				{
					cause: error,
				}
			);
		} finally {
			if (started) {
				await execFile("plannotator", ["inbox", "stop"], {
					env: processEnvironment,
					timeout: 30_000,
				});
			}
			await rm(root, { force: true, recursive: true });
		}
	}

	function runPi(
		root: string,
		env: NodeJS.ProcessEnv,
		mode: string,
		conversation: ReturnType<typeof assistantMessage>[]
	) {
		return new PiIntegrationTest({
			testName: `inbox-${mode}`,
			artifactsDir: testArtifactsDir(import.meta.filename),
			piCommand,
			cwd: root,
			isolateUserResources: true,
			rawMode: false,
			tuiSize: { cols: 140, rows: 42 },
			timeoutMs: 65_000,
			environment: {
				...env,
				...Object.fromEntries([["ASK_INBOX_TEST_MODE", mode]]),
			},
			extensions: [driver, extension],
			tools: ["ask_user", "wait_for_answers", "inbox_probe"],
			conversation,
		}).run("Exercise the real question form and private Inbox.");
	}

	for (const mode of ["inbox", "terminal", "race"] as const) {
		test(`real Pi accepts a ${mode} answer once and archives its Inbox card`, {
			timeout: 100_000,
		}, async () => {
			await isolatedInbox(async ({ root, env }) => {
				const title = `blocking-${mode}`;
				const result = await runPi(root, env, mode, [
					call("form", "ask_user", form(title)),
					call("archived", "inbox_probe", { action: "archive", first: title }),
					assistantMessage([text("Finished.")]),
				]);
				const execution = getToolExecution(result, "form");
				assert.equal(execution.isError, false);
				const answered = getToolExecutionDetails(execution) as AskResult;
				assert.equal(answered.cancelled, false);
				assert.equal(answered.answers[title].values.length, 1);
				const value = answered.answers[title].values[0];
				if (mode === "inbox") {
					assert.equal(value, "inbox");
					assert.equal(answered.answers[title].note, `note ${title}`);
					assert.equal(answered.comment, `comment ${title}`);
				} else if (mode === "terminal") {
					assert.equal(value, "terminal");
				} else {
					assert(["terminal", "inbox"].includes(value));
				}
				const archive = getToolExecution(result, "archived");
				assert.equal(archive.isError, false);
				assert.equal(
					(getToolExecutionDetails(archive) as { open: number }).open,
					0
				);
				assert.equal(
					getToolExecutions(result).filter(
						(event) => event.toolCallId === "form"
					).length,
					1
				);
			});
		});
	}

	test("real Pi mirrors both queued forms and routes the second answer before the first", {
		timeout: 100_000,
	}, async () => {
		await isolatedInbox(async ({ root, env }) => {
			const result = await runPi(root, env, "background", [
				call("first", "ask_user", form("first", true)),
				call("second", "ask_user", form("second", true)),
				call("answer-both", "inbox_probe", {
					action: "answer-queued",
					first: "first",
					second: "second",
				}),
				call("wait", "wait_for_answers", {}),
				assistantMessage([text("Finished.")]),
			]);
			for (const id of ["first", "second", "answer-both", "wait"]) {
				assert.equal(getToolExecution(result, id).isError, false, id);
			}
			const probe = getToolExecutionDetails(
				getToolExecution(result, "answer-both")
			) as { open: number; cards: Record<string, string> };
			assert.equal(probe.open, 0);
			assert.notEqual(probe.cards.first, probe.cards.second);
			const snapshot = result.traceEvents
				.filter((event) => event.type === "session_snapshot")
				.at(-1);
			assert(Array.isArray(snapshot?.branch));
			const completions = snapshot.branch.filter(
				(entry) =>
					entry.type === "custom" && entry.customType === ASK_COMPLETED_ENTRY
			);
			assert.equal(completions.length, 2);
			for (const title of ["first", "second"]) {
				const receipt = getToolExecutionDetails(
					getToolExecution(result, title)
				) as { requestId: string };
				const completion = completions.find(
					(entry) => entry.data.requestId === receipt.requestId
				);
				assert(completion, `No completion for ${title}`);
				assert.deepEqual(completion.data.result.answers[title].values, [
					"inbox",
				]);
			}
		});
	});

	test("a normal Pi shutdown withdraws its unanswered card", {
		timeout: 100_000,
	}, async () => {
		await isolatedInbox(async ({ root, dataDir, env }) => {
			await assert.rejects(
				runPi(root, env, "background", [
					call("form", "ask_user", form("quit", true)),
					call("quit", "inbox_probe", { action: "signal", first: "quit" }),
					assistantMessage([text("Unreachable.")]),
				]),
				/exited before settling/
			);
			const saved = JSON.parse(
				await readFile(join(dataDir, "quit-card.json"), "utf8")
			) as { thread: string; signaledAt: number };
			const shutdown = JSON.parse(
				await readFile(join(dataDir, "shutdown-evidence.json"), "utf8")
			) as { reason: string };
			assert.equal(shutdown.reason, "quit");
			const registry = JSON.parse(
				await readFile(join(dataDir, "inbox", "inbox.json"), "utf8")
			) as { port: number };
			let closed = false;
			while (!closed && Date.now() - saved.signaledAt < 15_000) {
				const result = await fetch(
					`http://127.0.0.1:${registry.port}/api/inbox/threads/${saved.thread}`
				);
				assert.equal(result.ok, true);
				closed = Boolean(
					((await result.json()) as { thread: Record<string, unknown> }).thread
						.resolved_at
				);
				if (!closed) {
					await new Promise<void>((resolve) => setTimeout(resolve, 50));
				}
			}
			assert(
				closed,
				"Normal shutdown did not archive its card within 15 seconds"
			);
		});
	});

	test("a live Pi sweeps a card left by a SIGKILLed Pi within the sweep window", {
		timeout: 120_000,
	}, async () => {
		await isolatedInbox(async ({ root, dataDir, env }) => {
			await assert.rejects(
				runPi(root, env, "background", [
					call("form", "ask_user", form("killed", true)),
					call("kill", "inbox_probe", { action: "kill", first: "killed" }),
					assistantMessage([text("Unreachable.")]),
				]),
				/exited before settling/
			);
			const evidence = JSON.parse(
				await readFile(join(dataDir, "kill-card.json"), "utf8")
			) as { thread: string };
			assert(evidence.thread, "The killed Pi never posted the test card");
			const result = await runPi(root, env, "background", [
				call("sweep", "inbox_probe", { action: "dead-swept" }),
				assistantMessage([text("Sweep verified.")]),
			]);
			const sweep = getToolExecution(result, "sweep");
			assert.equal(sweep.isError, false);
			const observed = getToolExecutionDetails(sweep) as {
				elapsedMs: number;
				thread: string;
			};
			assert.equal(observed.thread, evidence.thread);
			assert(observed.elapsedMs < 15_000);
		});
	});

	test("real /reload keeps the same Inbox thread and the person's unsent pick", {
		timeout: 100_000,
	}, async () => {
		await isolatedInbox(async ({ root, dataDir, env }) => {
			const reloadDriver = fileURLToPath(
				new URL("./fixtures/inbox-reload-driver.ts", import.meta.url)
			);
			const result = await new PiIntegrationTest({
				testName: "inbox-reload-draft",
				artifactsDir: testArtifactsDir(import.meta.filename),
				piCommand,
				cwd: root,
				isolateUserResources: true,
				rawMode: false,
				tuiSize: { cols: 140, rows: 42 },
				timeoutMs: 65_000,
				environment: env,
				extensions: [reloadDriver, extension],
				tools: ["ask_user", "wait_for_answers"],
				conversation: [assistantMessage([text("Reload verified.")])],
			}).run("/ask-inbox-reload");
			const evidence = JSON.parse(
				await readFile(join(dataDir, "reload-evidence.json"), "utf8")
			) as { before: string; after: string; draft: string[] };
			assert.equal(evidence.before, evidence.after);
			assert.deepEqual(evidence.draft, ["Draft option"]);
			const snapshot = result.traceEvents
				.filter((event) => event.type === "session_snapshot")
				.at(-1);
			assert(Array.isArray(snapshot?.branch));
			const completed = snapshot.branch.filter(
				(entry) =>
					entry.type === "custom" && entry.customType === ASK_COMPLETED_ENTRY
			);
			assert.equal(completed.length, 1);
			assert.deepEqual(completed[0].data.result.answers.q.values, ["final"]);
		});
	});

	for (const gate of ["off", "missing"] as const) {
		test(`real Pi leaves the terminal form unchanged when Plannotator is ${gate}`, {
			timeout: 100_000,
		}, async () => {
			await isolatedInbox(async ({ root, dataDir, env }) => {
				if (gate === "off") {
					await writeFile(join(dataDir, "inbox", "turned-on"), '{"on":false}');
				}
				const path = "/usr/bin:/bin";
				if (gate === "missing") {
					for (const directory of path.split(":")) {
						await assert.rejects(access(join(directory, "plannotator")));
					}
				}
				const result = await runPi(
					root,
					{
						...env,
						...(gate === "missing" ? Object.fromEntries([["PATH", path]]) : {}),
					},
					"disabled",
					[
						call("form", "ask_user", form(`disabled-${gate}`)),
						call("empty", "inbox_probe", { action: "empty" }),
						assistantMessage([text("Finished.")]),
					]
				);
				const answered = getToolExecutionDetails(
					getToolExecution(result, "form")
				) as AskResult;
				assert.deepEqual(answered.answers[`disabled-${gate}`].values, [
					"terminal",
				]);
				const probe = getToolExecution(result, "empty");
				assert.equal(probe.isError, false);
				assert.equal(
					(getToolExecutionDetails(probe) as { open: number }).open,
					0
				);
			});
		});
	}
});
