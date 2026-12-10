import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	assistantMessage,
	getToolExecution,
	getToolExecutionDetails,
	PiIntegrationTest,
	testArtifactsDir,
	text,
	toolCall,
} from "pi-coding-agent-test";
import { ASK_COMPLETED_ENTRY } from "../../src/background-ask-state.ts";

describe("Plannotator Inbox integration", {
	skip:
		process.env.ASK_INBOX_TEST !== "1" &&
		"Set ASK_INBOX_TEST=1 with the required external tools installed",
}, () => {
	const execFile = promisify(execFileCallback);
	const project = fileURLToPath(new URL("../../", import.meta.url));
	const extension = join(project, "src/index.ts");
	const driver = join(
		project,
		"tests/integration/fixtures/inbox-restart-driver.ts"
	);
	const sessionHost = join(
		project,
		"tests/fixtures/linked-answer-session-host.sh"
	);
	const piBinary = join(project, "node_modules/.bin/pi");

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

	const pending = {
		title: "restart",
		background: true,
		questions: [
			{
				id: "restart",
				prompt: "Choose restart?",
				context: "Context for restart.",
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
	};

	test("a pending question recovered after a killed Pi restarts gets a new Inbox card", {
		timeout: 180_000,
	}, async () => {
		const root = await mkdtemp(join(tmpdir(), "ask-inbox-restart-"));
		const dataDir = join(root, "data");
		const agentDir = join(root, "agent");
		const sessionDir = join(root, "sessions");
		await Promise.all([
			mkdir(join(dataDir, "inbox"), { recursive: true }),
			mkdir(agentDir, { recursive: true }),
			mkdir(sessionDir, { recursive: true }),
		]);
		await writeFile(
			join(dataDir, "inbox", "turned-on"),
			JSON.stringify({ on: true, by: "test" })
		);
		const session = SessionManager.create(root, sessionDir);
		session.appendMessage({
			role: "user",
			content: "Recovery fixture started.",
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		assert(sessionFile);
		const env = {
			...process.env,
			...Object.fromEntries([
				["HOME", root],
				["PI_CODING_AGENT_DIR", agentDir],
				["PLANNOTATOR_DATA_DIR", dataDir],
				["PLANNOTATOR_TEST_SANDBOX", root],
				["PLANNOTATOR_INBOX_CONNECT", "0"],
				["PLANNOTATOR_INBOX_TAILSCALE", "0"],
				["ASK_INBOX_TEST_DIR", dataDir],
				["ASK_TEST_SESSION", sessionFile],
				["ASK_TEST_PI_BINARY", piBinary],
			]),
		};
		let started = false;
		try {
			await execFile("plannotator", ["inbox", "--background"], {
				env,
				timeout: 30_000,
			});
			started = true;
			const run = (
				name: string,
				conversation: ReturnType<typeof assistantMessage>[]
			) =>
				new PiIntegrationTest({
					testName: name,
					artifactsDir: testArtifactsDir(import.meta.filename),
					piCommand: sessionHost,
					cwd: root,
					isolateUserResources: false,
					rawMode: false,
					tuiSize: { cols: 140, rows: 42 },
					timeoutMs: 65_000,
					environment: env,
					extensions: [driver, extension],
					tools: ["ask_user", "wait_for_answers", "restart_inbox_probe"],
					conversation,
				}).run("Exercise pending question recovery.");
			await assert.rejects(
				run("before-restart", [
					call("form", "ask_user", pending),
					call("kill", "restart_inbox_probe", { action: "kill" }),
					assistantMessage([text("Unreachable.")]),
				]),
				/exited before settling/
			);
			const original = JSON.parse(
				await readFile(join(dataDir, "restart-card.json"), "utf8")
			) as { thread: string; session: string };
			assert.equal(original.session, sessionFile);
			const result = await run("after-restart", [
				call("recovered", "restart_inbox_probe", { action: "verify" }),
				call("wait", "wait_for_answers", {}),
				assistantMessage([text("Recovered question answered.")]),
			]);
			const probe = getToolExecution(result, "recovered");
			assert.equal(probe.isError, false);
			const detail = getToolExecutionDetails(probe) as {
				previous: string;
				recovered: string;
				session: string;
			};
			assert.equal(detail.previous, original.thread);
			assert.equal(detail.session, sessionFile);
			assert.notEqual(detail.recovered, original.thread);
			assert.equal(getToolExecution(result, "wait").isError, false);
			const snapshot = result.traceEvents
				.filter((event) => event.type === "session_snapshot")
				.at(-1);
			assert(Array.isArray(snapshot?.branch));
			const completed = snapshot.branch.filter(
				(entry) =>
					entry.type === "custom" && entry.customType === ASK_COMPLETED_ENTRY
			);
			assert.equal(completed.length, 1);
			assert.deepEqual(completed[0].data.result.answers.restart.values, [
				"inbox",
			]);
		} finally {
			if (started) {
				await execFile("plannotator", ["inbox", "stop"], {
					env,
					timeout: 30_000,
				});
			}
			await rm(root, { force: true, recursive: true });
		}
	});
});
