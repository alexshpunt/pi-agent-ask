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

/** One call of `ask_user` in a Pi in RPC mode, as Circus starts it. */
async function ask(
	testName: string,
	switches: { name: string; on: boolean }[],
	background = false
) {
	const root = local("../../.tmp/");
	await mkdir(root, { recursive: true });
	const cwd = await mkdtemp(join(root, "circus-"));
	try {
		const result = await new PiIntegrationTest({
			testName,
			artifactsDir: testArtifactsDir(import.meta.filename),
			cwd,
			environment: {
				// biome-ignore lint/style/useNamingConvention: Environment variable name is part of the fixture contract.
				CIRCUS_SWITCHES: JSON.stringify(switches),
			},
			isolateUserResources: true,
			transport: "rpc",
			rawMode: false,
			extensions: [
				local("../../src/index.ts"),
				local("../fixtures/circus-driver.ts"),
			],
			tools: ["ask_user"],
			conversation: [
				assistantMessage(
					[
						toolCall({
							id: "form",
							name: "ask_user",
							arguments: {
								background,
								questions: [
									{
										id: "color",
										prompt: "Choose a color",
										options: [{ value: "red", label: "Red" }],
									},
								],
							},
						}),
					],
					{ stopReason: "toolUse" }
				),
				assistantMessage([text("Continued after the result")]),
			],
		}).run("Ask the user to choose a color.");
		const execution = getToolExecution(result, "form");
		const details = getToolExecutionDetails(execution) as
			| Partial<AskResult>
			| undefined;
		return {
			refused: execution.isError,
			// A question in the history gives its ID to the result.
			recorded: details?.requestId !== undefined,
			requests: result.providerRequests.length,
		};
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

for (const background of [false, true]) {
	test(`ask_user is refused while Circus shows the questions, background: ${background}`, {
		timeout: 60_000,
	}, async () => {
		assert.deepEqual(
			await ask(
				`circus-on-${background}`,
				[{ name: "questions", on: true }],
				background
			),
			{ refused: true, recorded: false, requests: 2 }
		);
	});
}

test("ask_user answers as without Circus when the user turned the questions off", {
	timeout: 60_000,
}, async () => {
	assert.deepEqual(
		await ask("circus-off", [
			{ name: "questions", on: true },
			{ name: "questions", on: false },
			{ name: "browser", on: true },
		]),
		{ refused: false, recorded: true, requests: 2 }
	);
});
