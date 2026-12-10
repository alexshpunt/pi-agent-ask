import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	assistantMessage,
	getToolExecution,
	getToolExecutionDetails,
	PiIntegrationTest,
	testArtifactsDir,
	text,
	toolCall,
} from "pi-coding-agent-test";

describe("Plannotator Inbox integration", {
	skip:
		process.env.ASK_INBOX_TEST !== "1" &&
		"Set ASK_INBOX_TEST=1 with the required external tools installed",
}, () => {
	const execFile = promisify(execFileCallback);
	const extension = fileURLToPath(
		new URL("../../src/index.ts", import.meta.url)
	);
	const driver = fileURLToPath(
		new URL("./fixtures/inbox-cancel-withdraw-driver.ts", import.meta.url)
	);
	const piCommand = fileURLToPath(
		new URL("../../node_modules/.bin/pi", import.meta.url)
	);
	const form = {
		title: "cancel",
		questions: [
			{
				id: "cancel",
				prompt: "Choose cancel?",
				context: "Context for cancel.",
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

	for (const mode of ["cancel", "withdraw", "dispose"] as const) {
		test(`real Pi archives the Inbox card after ${mode}`, {
			timeout: 100_000,
		}, async () => {
			const root = await mkdtemp(join(tmpdir(), "ask-inbox-close-"));
			const dataDir = join(root, "data");
			const env = Object.fromEntries([
				["HOME", root],
				["PLANNOTATOR_DATA_DIR", dataDir],
				["PLANNOTATOR_TEST_SANDBOX", root],
				["PLANNOTATOR_INBOX_CONNECT", "0"],
				["PLANNOTATOR_INBOX_TAILSCALE", "0"],
				["ASK_INBOX_TEST_DIR", dataDir],
				["ASK_CANCEL_TEST_MODE", mode],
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
				const conversation =
					mode === "cancel"
						? [
								assistantMessage(
									[
										toolCall({
											id: "cancel-form",
											name: "ask_user",
											arguments: form,
											chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
										}),
									],
									{ stopReason: "toolUse" }
								),
							]
						: [assistantMessage([text("Done.")])];
				const result = await new PiIntegrationTest({
					testName: `inbox-${mode}-close`,
					artifactsDir: testArtifactsDir(import.meta.filename),
					piCommand,
					cwd: root,
					isolateUserResources: true,
					rawMode: false,
					tuiSize: { cols: 140, rows: 42 },
					timeoutMs: 65_000,
					environment: env,
					extensions: [driver, extension],
					tools: ["ask_user"],
					conversation,
				}).run(
					mode === "cancel"
						? "Cancel the visible question."
						: `/ask-inbox-${mode}`
				);
				const failure = await readFile(
					join(dataDir, `${mode}-error.txt`),
					"utf8"
				).catch(() => undefined);
				assert.equal(failure, undefined, failure);
				const evidence = JSON.parse(
					await readFile(join(dataDir, `${mode}-evidence.json`), "utf8")
				) as {
					thread: string;
					archived: boolean;
					cancelled?: boolean;
					treeSeen?: boolean;
				};
				assert(evidence.thread);
				assert.equal(evidence.archived, true);
				if (mode === "cancel") {
					assert.equal(evidence.cancelled, true);
					assert.equal(
						(
							getToolExecutionDetails(
								getToolExecution(result, "cancel-form")
							) as { cancelled: boolean }
						).cancelled,
						true
					);
				}
				if (mode === "withdraw") {
					assert.equal(evidence.treeSeen, true);
				}
			} catch (error) {
				const failure = await readFile(
					join(dataDir, `${mode}-error.txt`),
					"utf8"
				).catch(() => "(no driver error)");
				const mirrorLog = await readFile(
					join(dataDir, "inbox", "pi-agent-ask.log"),
					"utf8"
				).catch(() => "(no mirror log)");
				throw new Error(
					`Private Inbox ${mode} fixture failed: ${failure}; mirror: ${mirrorLog}`,
					{ cause: error }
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
		});
	}
});
