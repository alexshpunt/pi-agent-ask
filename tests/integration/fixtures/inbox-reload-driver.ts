import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requestExtensionAsk } from "../../../src/extension-ask.ts";
import {
	PI_ASK_STARTED_EVENT,
	type RemoteAskStartedEvent,
} from "../../../src/remote-ask.ts";
import {
	answer,
	archived,
	openThread,
	post,
	privateInbox,
} from "./inbox-driver.ts";

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const title = "reload-draft";

function testDirectory(): string {
	const directory = process.env.ASK_INBOX_TEST_DIR;
	if (typeof directory !== "string") {
		throw new Error("Missing private Inbox test directory");
	}
	assert(directory.startsWith("/tmp/"));
	return directory;
}

// biome-ignore lint/style/noDefaultExport: Pi loads this fixture as an extension.
export default function reloadDriver(pi: ExtensionAPI): void {
	let flowStarted = false;
	pi.events.on(PI_ASK_STARTED_EVENT, (value) => {
		if ((value as RemoteAskStartedEvent).title === title) {
			flowStarted = true;
		}
	});
	pi.on("session_start", (event, ctx) => {
		if (event.reason === "reload") {
			verifyReload().catch(async (error) => {
				await writeFile(
					join(testDirectory(), "driver-error.txt"),
					String(error)
				);
				ctx.ui.notify(`Reload fixture failed: ${String(error)}`, "error");
			});
		}
	});
	pi.registerCommand("ask-inbox-reload", {
		description:
			"Create a private Inbox draft and reload this real Pi session.",
		async handler(_args, ctx) {
			const request = requestExtensionAsk(pi.events, {
				ctx,
				owner: "inbox-reload-fixture",
				toolCallId: "reload-fixture",
				params: {
					title,
					questions: [
						{
							id: "q",
							prompt: "Keep the pick on reload?",
							options: [
								{ label: "Draft option", value: "draft" },
								{ label: "Final option", value: "final" },
							],
						},
					],
				},
			});
			assert(request, "ask extension did not accept the queue event");
			assert.equal((await request).status, "queued");
			const server = await privateInbox();
			const thread = await openThread(server, title);
			const message = thread.messages.find((item) => item.questions?.length);
			assert(message?.questions?.length);
			const question = message.questions[0];
			await post(server, `/api/inbox/messages/${message.id}/picks`, {
				questions: [
					{
						key: question.key,
						revision: question.revision,
						answer: {
							v: 1,
							key: question.key,
							kind: question.kind,
							prompt: question.prompt,
							selected: ["Draft option"],
						},
					},
				],
			});
			await writeFile(
				join(testDirectory(), "reload-card.json"),
				JSON.stringify({ thread: thread.thread_id })
			);
			await ctx.reload();
		},
	});
	async function verifyReload(): Promise<void> {
		const saved = JSON.parse(
			await readFile(join(testDirectory(), "reload-card.json"), "utf8")
		) as { thread: string };
		const server = await privateInbox();
		const end = Date.now() + 20_000;
		while (!flowStarted && Date.now() < end) {
			await pause();
		}
		assert(flowStarted, "Reload did not restore the pending question form");
		const thread = await openThread(server, title);
		assert.equal(
			thread.thread_id,
			saved.thread,
			"Reload replaced the existing Inbox card"
		);
		const question = thread.messages.find((item) => item.questions?.length)
			?.questions?.[0];
		assert.equal(question?.state, "picked");
		assert.deepEqual(question?.answer?.selected, ["Draft option"]);
		await answer(server, thread, title);
		await archived(server, thread.thread_id);
		await writeFile(
			join(testDirectory(), "reload-evidence.json"),
			JSON.stringify({
				before: saved.thread,
				after: thread.thread_id,
				draft: question?.answer?.selected,
			})
		);
		pi.sendUserMessage("Reload Inbox verification complete.");
	}
}
