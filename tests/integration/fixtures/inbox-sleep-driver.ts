import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	ExtensionAPI,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { requestExtensionAsk } from "../../../src/extension-ask.ts";

// biome-ignore lint/style/noDefaultExport: Pi loads this fixture as an extension.
export default function sleepDriver(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const root = process.env.ASK_INBOX_SLEEP_ROOT;
		assert(root);
		assert(root.startsWith("/tmp/"));
		ctx.ui.setStatus("inbox-sleep-fixture", "Inbox sleep fixture ready");
		await writeFile(
			join(root, "ready.json"),
			JSON.stringify({ pid: process.pid })
		);
	});
	pi.registerCommand("inbox-sleep-start", {
		description: "Queue a question for the isolated Herdr sleep test.",
		async handler(_args, ctx) {
			const root = process.env.ASK_INBOX_SLEEP_ROOT;
			assert(root);
			assert(root.startsWith("/tmp/"));
			// Real agent questions follow a conversation. Pi deliberately does not flush
			// custom entries to a new session until a user or assistant message exists.
			(ctx.sessionManager as SessionManager).appendMessage({
				role: "user",
				content: [{ type: "text", text: "Start the sleep recovery fixture." }],
				timestamp: Date.now(),
			});
			const request = requestExtensionAsk(pi.events, {
				ctx,
				owner: "inbox-sleep-fixture",
				toolCallId: "inbox-sleep",
				params: {
					title: "sleep-recovery",
					questions: [
						{
							id: "sleep-question",
							prompt: "Keep the pending question while asleep?",
							options: [{ label: "Yes", value: "yes" }],
						},
					],
				},
			});
			assert(request, "Ask did not accept the queue event");
			const receipt = await request;
			assert.equal(receipt.status, "queued");
			const session = ctx.sessionManager.getSessionFile();
			assert(session, "Pending question must have a persisted session");
			await writeFile(
				join(root, "seed.json"),
				JSON.stringify({ session, receipt })
			);
		},
	});
}
