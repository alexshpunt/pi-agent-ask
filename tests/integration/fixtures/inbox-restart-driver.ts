import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { answer, archived, openThread, privateInbox } from "./inbox-driver.ts";

interface SavedCard {
	session: string;
	thread: string;
}

function evidencePath(): string {
	const directory = process.env.ASK_INBOX_TEST_DIR;
	assert(typeof directory === "string" && directory.startsWith("/tmp/"));
	return join(directory, "restart-card.json");
}

// biome-ignore lint/style/noDefaultExport: Pi loads this fixture as an extension.
export default function restartDriver(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "restart_inbox_probe",
		label: "Restart Inbox test probe",
		description: "Inspect the isolated Inbox across a real process restart.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("kill"), Type.Literal("verify")]),
		}),
		async execute(_id, args, _signal, _update, ctx) {
			const server = await privateInbox();
			if (args.action === "kill") {
				const card = await openThread(server, "restart");
				const session = ctx.sessionManager.getSessionFile();
				assert(session, "First Pi did not persist its session");
				await writeFile(
					evidencePath(),
					JSON.stringify({ thread: card.thread_id, session })
				);
				process.kill(process.pid, "SIGKILL");
				throw new Error("SIGKILL returned without terminating test Pi");
			}
			const saved = JSON.parse(
				await readFile(evidencePath(), "utf8")
			) as SavedCard;
			assert.equal(ctx.sessionManager.getSessionFile(), saved.session);
			// The new live Pi sweeps the dead process, then remirrors its recovered request.
			await archived(server, saved.thread);
			const card = await openThread(server, "restart");
			assert.notEqual(card.thread_id, saved.thread);
			await answer(server, card, "restart");
			await archived(server, card.thread_id);
			return {
				content: [{ type: "text" as const, text: "Recovered card answered." }],
				details: {
					previous: saved.thread,
					recovered: card.thread_id,
					session: saved.session,
				},
			};
		},
	});
}
