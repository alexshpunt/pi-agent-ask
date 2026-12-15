import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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

const root = fileURLToPath(new URL("../../", import.meta.url));
const driver = join(root, "tests/integration/fixtures/open-forms-driver.ts");
const extension = join(root, "src/index.ts");
const call = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage([toolCall({ id, name, arguments: args })], {
		stopReason: "toolUse",
	});
const form = (title: string, background = false) => ({
	title,
	background,
	questions: [
		{
			id: title,
			prompt: `${title === "foreground" ? "Foreground" : "Recovered"} question?`,
			options: [{ value: "yes", label: "Yes" }],
		},
	],
});
interface Form {
	background: boolean;
	createdAt: string;
	flowId: string;
	questions: number;
	title: string;
}
interface Snapshot {
	forms: Form[];
	version: number;
}
interface Details {
	result?: {
		both: Snapshot;
		afterAnswer: Snapshot;
		empty: Snapshot;
		automaticBoth: boolean;
	};
	snapshot: Snapshot;
	snapshots: Snapshot[];
}
const details = (
	result: Parameters<typeof getToolExecution>[0],
	id: string
) => {
	const execution = getToolExecution(result, id);
	assert.equal(execution.isError, false, id);
	return getToolExecutionDetails(execution) as Details;
};
function checkForm(snapshot: Snapshot, title: string, background: boolean) {
	assert.equal(snapshot.version, 1);
	const item = snapshot.forms.find((entry) => entry.title === title);
	assert(item, `Missing ${title} in ${JSON.stringify(snapshot)}`);
	assert.equal(item.background, background);
	assert.equal(item.questions, 1);
	assert.equal(typeof item.flowId, "string");
	assert(item.flowId.length > 0);
	assert(Number.isFinite(Date.parse(item.createdAt)));
	return item;
}

test("open-forms snapshots track concurrent foreground and background forms through answer and cancel", {
	timeout: 60_000,
}, async () => {
	const result = await new PiIntegrationTest({
		testName: "open-forms-lifecycle",
		artifactsDir: testArtifactsDir(import.meta.filename),
		cwd: root,
		isolateUserResources: true,
		rawMode: false,
		extensions: [driver, extension],
		tools: ["ask_user", "open_forms_probe"],
		conversation: [
			call("arm", "open_forms_probe", { action: "arm" }),
			call("foreground", "ask_user", form("foreground")),
			call("result", "open_forms_probe", { action: "result" }),
			assistantMessage([text("Forms checked.")]),
		],
	}).run("Open and resolve forms.");
	assert.equal(getToolExecution(result, "foreground").isError, false);
	const record = details(result, "result");
	assert(record.result);
	assert.equal(
		record.result.automaticBoth,
		true,
		"both open forms are broadcast without a request"
	);
	const { both, afterAnswer, empty } = record.result;
	assert.equal(both.forms.length, 2);
	const foreground = checkForm(both, "foreground", false);
	const background = checkForm(both, "background", true);
	assert.notEqual(foreground.flowId, background.flowId);
	assert.equal(afterAnswer.forms.length, 1);
	assert.equal(
		checkForm(afterAnswer, "background", true).flowId,
		background.flowId
	);
	assert.deepEqual(empty, { version: 1, forms: [] });
	assert(record.snapshots.some((snapshot) => snapshot.forms.length === 2));
	assert(record.snapshots.some((snapshot) => snapshot.forms.length === 0));
});

test("open-forms request reports a queued background form recovered in a new Pi process", {
	timeout: 120_000,
}, async () => {
	const workspace = await mkdtemp(join(tmpdir(), "ask-open-forms-"));
	try {
		const agentDir = join(workspace, "agent");
		const sessionDir = join(workspace, "sessions");
		await Promise.all([mkdir(agentDir), mkdir(sessionDir)]);
		const session = SessionManager.create(workspace, sessionDir);
		session.appendMessage({
			role: "user",
			content: "Recovery fixture started.",
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		assert(sessionFile);
		const run = (
			name: string,
			conversation: ReturnType<typeof assistantMessage>[]
		) =>
			new PiIntegrationTest({
				testName: name,
				artifactsDir: testArtifactsDir(import.meta.filename),
				cwd: workspace,
				piCommand: join(root, "tests/fixtures/linked-answer-session-host.sh"),
				isolateUserResources: false,
				rawMode: false,
				// A fixed TUI size uses standalone processes; this case verifies a real restart.
				tuiSize: { cols: 140, rows: 42 },
				timeoutMs: 50_000,
				environment: Object.fromEntries([
					["PI_CODING_AGENT_DIR", agentDir],
					["ASK_TEST_SESSION", sessionFile],
					["ASK_TEST_PI_BINARY", join(root, "node_modules/.bin/pi")],
				]),
				extensions: [driver, extension],
				tools: ["ask_user", "open_forms_probe"],
				conversation,
			}).run("Inspect pending form recovery.");
		const first = await run("open-forms-before-restart", [
			call("queue", "ask_user", form("recovered", true)),
			call("before", "open_forms_probe", { action: "snapshot" }),
			assistantMessage([text("Leaving the form pending.")]),
		]);
		assert.equal(getToolExecution(first, "queue").isError, false);
		const before = details(first, "before").snapshot;
		assert.equal(before.forms.length, 1);
		checkForm(before, "recovered", true);
		const second = await run("open-forms-after-restart", [
			call("after", "open_forms_probe", { action: "snapshot" }),
			call("cancel", "open_forms_probe", { action: "cancel" }),
			assistantMessage([text("Recovered form cancelled.")]),
		]);
		const after = details(second, "after").snapshot;
		assert.equal(after.forms.length, 1);
		checkForm(after, "recovered", true);
		assert.deepEqual(details(second, "cancel").snapshot, {
			version: 1,
			forms: [],
		});
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
});
