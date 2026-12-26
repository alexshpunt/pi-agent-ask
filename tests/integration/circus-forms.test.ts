import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	assistantMessage,
	getToolExecution,
	getToolExecutionDetails,
	PiIntegrationTest,
	testArtifactsDir,
	text,
	toolCall,
} from "pi-coding-agent-test";
import type { AskResult } from "../../src/types.ts";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** One question to a Pi in RPC mode. The driver takes the part of Circus. */
async function ask(title: "answer" | "off", background: boolean) {
	const root = local("../../.tmp/");
	await mkdir(root, { recursive: true });
	const cwd = await mkdtemp(join(root, "circus-forms-"));
	const questions = [
		{
			id: "color",
			prompt: "Choose a color",
			options: [
				{ value: "red", label: "Red" },
				{ value: "blue", label: "Blue" },
			],
		},
	];
	try {
		return await new PiIntegrationTest({
			testName: `circus-forms-${title}-${background}`,
			artifactsDir: testArtifactsDir(import.meta.filename),
			cwd,
			isolateUserResources: true,
			transport: "rpc",
			rawMode: false,
			extensions: [
				local("../../src/index.ts"),
				local("../fixtures/circus-driver.ts"),
			],
			tools: ["ask_user", "wait_for_answers"],
			conversation: [
				assistantMessage(
					[
						toolCall({
							id: "form",
							name: "ask_user",
							arguments: { title, background, questions },
						}),
					],
					{ stopReason: "toolUse" }
				),
				...(background
					? [
							assistantMessage(
								[
									toolCall({
										id: "wait",
										name: "wait_for_answers",
										arguments: {},
									}),
								],
								{ stopReason: "toolUse" }
							),
						]
					: []),
				assistantMessage([text("Continued after the result")]),
			],
		}).run("Ask the user to choose a color.");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

test("real RPC Pi waits for the answer from Circus", {
	timeout: 60_000,
}, async () => {
	const result = await ask("answer", false);
	const details = getToolExecutionDetails(
		getToolExecution(result, "form")
	) as AskResult;
	assert.deepEqual(details.answers.color.labels, ["Blue"]);
	assert.equal(result.providerRequests.length, 2);
});

test("real RPC Pi goes on without the answer when Circus turns the form off", {
	timeout: 60_000,
}, async () => {
	const result = await ask("off", false);
	const execution = getToolExecution(result, "form");
	assert.equal(execution.isError, false);
	const details = getToolExecutionDetails(execution) as AskResult;
	assert.equal(details.cancelled, true);
	assert.equal(result.providerRequests.length, 2);
});

test("real RPC Pi queues a background question for Circus", {
	timeout: 60_000,
}, async () => {
	const result = await ask("answer", true);
	const details = getToolExecutionDetails(getToolExecution(result, "wait")) as {
		results: { result: AskResult }[];
	};
	assert.deepEqual(details.results[0].result.answers.color.values, ["blue"]);
});
