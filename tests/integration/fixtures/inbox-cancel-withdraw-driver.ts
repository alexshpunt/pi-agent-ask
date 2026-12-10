import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requestExtensionAsk } from "../../../src/extension-ask.ts";
import { createRemoteAskRuntime } from "../../../src/remote-ask.ts";
import { archived, openThread, privateInbox } from "./inbox-driver.ts";

const form = (title: string) => ({
	title,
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

function evidencePath(name: string): string {
	const directory = process.env.ASK_INBOX_TEST_DIR;
	assert(typeof directory === "string" && directory.startsWith("/tmp/"));
	return join(directory, name);
}

// biome-ignore lint/style/noDefaultExport: Pi loads fixture extensions by default export.
export default function cancelWithdrawDriver(pi: ExtensionAPI): void {
	let cancelThread: string | undefined;
	let failure: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (process.env.ASK_CANCEL_TEST_MODE !== "cancel") {
			return;
		}
		const custom = ctx.ui.custom.bind(ctx.ui);
		ctx.ui.custom = (factory, options) =>
			custom(async (...args) => {
				const component = await factory(...args);
				(async () => {
					const server = await privateInbox();
					const thread = await openThread(server, "cancel");
					cancelThread = thread.thread_id;
					component.handleInput?.("\u0003");
				})().catch((error) => {
					failure = String(error);
					component.handleInput?.("\u0003");
				});
				return component;
			}, options);
	});
	pi.on("tool_result", async (event) => {
		if (
			process.env.ASK_CANCEL_TEST_MODE !== "cancel" ||
			event.toolName !== "ask_user"
		) {
			return;
		}
		try {
			assert.equal(failure, undefined, failure);
			assert(cancelThread, "Terminal cancel did not reach an open Inbox card");
			assert.equal((event.details as { cancelled?: boolean })?.cancelled, true);
			await archived(await privateInbox(), cancelThread);
			await writeFile(
				evidencePath("cancel-evidence.json"),
				JSON.stringify({
					thread: cancelThread,
					cancelled: true,
					archived: true,
				})
			);
		} catch (error) {
			await writeFile(evidencePath("cancel-error.txt"), String(error));
		}
	});
	pi.registerCommand("ask-inbox-dispose", {
		description: "Dispose a real remote flow and check its private Inbox card.",
		async handler() {
			const runtime = createRemoteAskRuntime(pi.events);
			try {
				const input = form("dispose");
				const flow = runtime.startFlow({
					source: "ask:resume",
					title: input.title,
					questions: input.questions.map((question) => ({
						...question,
						label: "Q1",
						type: "single" as const,
					})),
					onSubmit: () => ({ ok: true }),
				});
				const server = await privateInbox();
				const thread = await openThread(server, "dispose");
				flow.dispose();
				await archived(server, thread.thread_id);
				await writeFile(
					evidencePath("dispose-evidence.json"),
					JSON.stringify({ thread: thread.thread_id, archived: true })
				);
				pi.sendUserMessage("Dispose verification complete.");
			} catch (error) {
				await writeFile(evidencePath("dispose-error.txt"), String(error));
				pi.sendUserMessage("Dispose verification failed.");
			} finally {
				runtime.disposeAll();
			}
		},
	});
	pi.registerCommand("ask-inbox-withdraw", {
		description: "Withdraw a branch-owned private Inbox question.",
		async handler(_args, ctx) {
			try {
				pi.appendEntry("inbox-test:anchor", {});
				const anchor = ctx.sessionManager.getLeafId();
				assert(anchor);
				const request = requestExtensionAsk(pi.events, {
					ctx,
					owner: "inbox-withdraw-test",
					toolCallId: "withdraw-test",
					params: form("withdraw"),
				});
				assert(request);
				const receipt = await request;
				assert.equal(receipt.status, "queued");
				const server = await privateInbox();
				const thread = await openThread(server, "withdraw");
				let treeSeen = false;
				const unsubscribe = pi.on("session_tree", () => {
					treeSeen = true;
				});
				try {
					await ctx.navigateTree(anchor, { summarize: false });
				} finally {
					unsubscribe();
				}
				assert(treeSeen, "Pi did not navigate its session tree");
				await archived(server, thread.thread_id);
				await writeFile(
					evidencePath("withdraw-evidence.json"),
					JSON.stringify({ thread: thread.thread_id, treeSeen, archived: true })
				);
				pi.sendUserMessage("Withdraw verification complete.");
			} catch (error) {
				await writeFile(evidencePath("withdraw-error.txt"), String(error));
				pi.sendUserMessage("Withdraw verification failed.");
			}
		},
	});
}
