import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	assistantMessage,
	getToolExecution,
	getToolExecutionDetails,
	PiIntegrationTest,
	text,
	toolCall,
} from "pi-coding-agent-test";

const compact =
	process.env.PI_COMPACT_TEST_EXTENSION ??
	fileURLToPath(new URL("../../../pi-compact/index.ts", import.meta.url));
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

// This is an inter-extension test: no fake compact implementation or synthetic checkpoint event.
test("real pi-compact archives covered ask records and history still reads them", {
	timeout: 120_000,
	skip:
		!existsSync(compact) &&
		"Set PI_COMPACT_TEST_EXTENSION to a pi-compact checkout",
}, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "ask-checkpoint-"));
	try {
		await mkdir(join(cwd, ".pi"));
		await writeFile(
			join(cwd, ".pi/settings.json"),
			JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 200 } })
		);
		const result = await new PiIntegrationTest({
			testName: "ask-real-compact-checkpoint",
			artifactsDir: join(cwd, "artifacts"),
			cwd,
			isolateUserResources: true,
			rawMode: false,
			timeoutMs: 100_000,
			extensions: [
				fileURLToPath(
					new URL("./fixtures/checkpoint-driver.ts", import.meta.url)
				),
				fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
				compact,
			],
			tools: ["ask_user", "compact", "list_ask_history"],
			conversation: [
				call("old-ask", "ask_user", {
					questions: [
						{
							id: "choice",
							prompt: "Archived checkpoint question?",
							context: "Historical context. ".repeat(1500),
							options: [{ value: "yes", label: "Yes" }],
						},
					],
				}),
				call("compact", "compact", {
					summary: "Continue and inspect the saved question history.",
					fresh: true,
				}),
				call("history", "list_ask_history", {}),
				assistantMessage([
					text("History checked.", {
						chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
					}),
				]),
			],
		}).run("Ask a question, compact, then inspect history.");
		for (const id of ["old-ask", "compact", "history"]) {
			assert.equal(getToolExecution(result, id).isError, false, id);
		}
		const history = getToolExecutionDetails(
			getToolExecution(result, "history")
		) as { records: Array<{ prompt: string; status: string }> };
		assert(
			history.records.some(
				(record) =>
					record.prompt === "Archived checkpoint question?" &&
					record.status === "answered"
			)
		);
		const lines = (data: string) =>
			data
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		const live = lines(
			await readFile(join(cwd, "checkpoint-live.jsonl"), "utf8")
		);
		const archived = lines(
			await readFile(join(cwd, "checkpoint-archive.jsonl"), "utf8")
		);
		const checkpoint = live.find(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === "pi-compact:checkpoint" &&
				entry.data?.owner === "pi-agent-ask"
		);
		assert(checkpoint, "ask wrote a checkpoint before the trim snapshot");
		assert.equal(checkpoint.data.version, 1);
		assert(checkpoint.data.covers.length > 0);
		const liveIds = new Set(live.map((entry) => entry.id));
		assert(
			archived.some(
				(entry) =>
					checkpoint.data.covers.includes(entry.id) && !liveIds.has(entry.id)
			),
			"a covered ask record was actually trimmed into the archive"
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("real Pi resumes a compacted open draft and delivers an undelivered answer once", {
	timeout: 180_000,
	skip:
		!existsSync(compact) &&
		"Set PI_COMPACT_TEST_EXTENSION to a pi-compact checkout",
}, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "ask-checkpoint-resume-"));
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const driver = fileURLToPath(
		new URL("./fixtures/checkpoint-driver.ts", import.meta.url)
	);
	const ask = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
	try {
		await mkdir(join(cwd, ".pi"));
		await writeFile(
			join(cwd, ".pi/settings.json"),
			JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 200 } })
		);
		await writeFile(
			join(cwd, "filler.txt"),
			"Checkpoint resume filler.\n".repeat(800)
		);
		const first = await new PiIntegrationTest({
			testName: "ask-checkpoint-create",
			cwd,
			artifactsDir: join(cwd, "artifacts"),
			isolateUserResources: true,
			rawMode: false,
			timeoutMs: 100_000,
			environment: {
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				ASK_CHECKPOINT_PHASE: "seed",
			},
			extensions: [driver, ask, compact],
			tools: ["read", "compact"],
			conversation: [
				call("filler", "read", { path: "filler.txt" }),
				call("compact-resume", "compact", {
					summary: "Continue with the saved questions.",
					fresh: true,
				}),
				assistantMessage([text("Compaction complete.")]),
			],
		}).run("Read the filler, then compact the session.");
		assert.equal(getToolExecution(first, "compact-resume").isError, false);
		const session = join(cwd, "checkpoint-live.jsonl");
		const entries = (await readFile(session, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const checkpoint = entries.find(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === "pi-compact:checkpoint" &&
				entry.data?.owner === "pi-agent-ask"
		);
		assert(checkpoint);
		assert(checkpoint.data.covers.length > 0);
		const archive = (
			await readFile(join(cwd, "checkpoint-archive.jsonl"), "utf8")
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		for (const type of ["ask:queue-draft", "ask:queue-completed"]) {
			assert(
				archive.some(
					(entry) =>
						entry.customType === type &&
						checkpoint.data.covers.includes(entry.id) &&
						!entries.some((live) => live.id === entry.id)
				),
				`${type} must be covered and trimmed`
			);
		}
		assert(
			!entries.some(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === "ask:background-answer" &&
					entry.details?.requestId === "answer-request"
			),
			"answer was not delivered before resume"
		);
		const resumed = await new PiIntegrationTest({
			testName: "ask-checkpoint-resume",
			cwd,
			artifactsDir: join(cwd, "artifacts"),
			piCommand: join(root, "tests/fixtures/linked-answer-session-host.sh"),
			isolateUserResources: false,
			rawMode: false,
			timeoutMs: 100_000,
			environment: {
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				ASK_CHECKPOINT_PHASE: "resume",
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				ASK_TEST_SESSION: session,
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				ASK_TEST_PI_BINARY: join(root, "node_modules/.bin/pi"),
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				PI_CODING_AGENT_DIR: join(cwd, "agent"),
			},
			extensions: [driver, ask],
			tools: ["checkpoint_probe"],
			conversation: [
				call("probe-one", "checkpoint_probe", {}),
				call("probe-two", "checkpoint_probe", {}),
				assistantMessage([text("Recovery inspected.")]),
			],
		}).run("Inspect recovered state twice.");
		for (const id of ["probe-one", "probe-two"]) {
			assert.equal(getToolExecution(resumed, id).isError, false);
		}
		const snapshot = getToolExecutionDetails(
			getToolExecution(resumed, "probe-two")
		) as {
			requests: Array<{
				requestId: string;
				draft?: { editorText: string; state: { view: unknown } };
				delivered: boolean;
			}>;
			deliveries: number;
		};
		const draft = snapshot.requests.find(
			(request) => request.requestId === "draft-request"
		);
		assert.equal(draft?.draft?.editorText, "unfinished checkpoint draft");
		assert.deepEqual(draft?.draft?.state.view, {
			kind: "input",
			questionId: "draft",
		});
		assert.equal(
			snapshot.requests.find(
				(request) => request.requestId === "answer-request"
			)?.delivered,
			true
		);
		assert.equal(
			snapshot.deliveries,
			1,
			"undelivered answer appears exactly once after resume and subsequent turns"
		);
		assert(
			resumed.terminalOutput.includes("unfinished checkpoint draft"),
			"the resumed form displays the draft editor text before shutdown"
		);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
