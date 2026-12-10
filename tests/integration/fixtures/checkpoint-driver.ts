import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expandAskCheckpoint } from "../../../src/ask-checkpoint.ts";
import { restoreQueuedRequests } from "../../../src/background-ask-state.ts";
import { getAskConfigStore } from "../../../src/config/store.ts";
import {
	PI_ASK_STARTED_EVENT,
	PI_ASK_SUBMIT_EVENT,
	type RemoteAskStartedEvent,
} from "../../../src/remote-ask.ts";
import { createInitialState } from "../../../src/state/create.ts";

// biome-ignore lint/style/noDefaultExport: Pi loads fixture extensions through a default factory.
export default function checkpointDriver(pi: ExtensionAPI): void {
	let seeded = false;
	let started = 0;
	pi.on("before_agent_start", () => {
		if (process.env.ASK_CHECKPOINT_PHASE !== "seed" || seeded) {
			return;
		}
		seeded = true;
		const params = (id: string) => ({
			background: true,
			questions: [
				{
					id,
					prompt: `Saved ${id}?`,
					options: [{ value: "yes", label: "Yes" }],
				},
			],
		});
		const draftParams = params("draft");
		pi.appendEntry("ask:queued", {
			version: 1,
			requestId: "draft-request",
			params: draftParams,
			presentSingleAsMulti: false,
		});
		const state = createInitialState(draftParams);
		state.view = { kind: "input", questionId: "draft" };
		state.activeOptionIndex = 1;
		pi.appendEntry("ask:queue-draft", {
			requestId: "draft-request",
			draft: { state, editorText: "unfinished checkpoint draft" },
		});
		pi.appendEntry("ask:queued", {
			version: 1,
			requestId: "answer-request",
			params: params("answer"),
			presentSingleAsMulti: false,
		});
		pi.appendEntry("ask:queue-completed", {
			requestId: "answer-request",
			result: {
				cancelled: false,
				questions: [
					{
						id: "answer",
						label: "Q1",
						prompt: "Saved answer?",
						type: "single",
					},
				],
				answers: { answer: { values: ["yes"], labels: ["Yes"], indices: [1] } },
			},
		});
	});
	pi.registerTool({
		name: "checkpoint_probe",
		label: "Checkpoint probe",
		description: "Inspect recovered checkpoint state.",
		parameters: Type.Object({}),
		async execute(_id, _args, _signal, _onUpdate, ctx) {
			await delay(500);
			const branch = ctx.sessionManager.getBranch();
			const requests = restoreQueuedRequests(expandAskCheckpoint(branch));
			const deliveries = branch.filter(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === "ask:background-answer" &&
					(entry.details as { requestId?: string } | undefined)?.requestId ===
						"answer-request"
			).length;
			return Promise.resolve({
				content: [{ type: "text", text: "Checkpoint inspected" }],
				details: { requests, deliveries, mode: ctx.mode, started },
			});
		},
	});
	pi.on("session_start", async () => {
		const store = getAskConfigStore();
		const config = await store.getConfig();
		await store.save({
			...config,
			behaviour: { ...config.behaviour, historyTools: true },
		});
	});
	pi.events.on(PI_ASK_STARTED_EVENT, (value) => {
		started += 1;
		if (process.env.ASK_CHECKPOINT_PHASE === "resume") {
			return;
		}
		const flow = value as RemoteAskStartedEvent;
		setImmediate(() =>
			pi.events.emit(PI_ASK_SUBMIT_EVENT, {
				version: 1,
				flowId: flow.flowId,
				requestId: "fixture-submit",
				response: { kind: "answer", answers: { choice: { values: ["yes"] } } },
			})
		);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) {
			return;
		}
		if (file !== join(ctx.cwd, "checkpoint-live.jsonl")) {
			copyFileSync(file, join(ctx.cwd, "checkpoint-live.jsonl"));
		}
		const archive = file.replace(/\.jsonl$/, ".archive.jsonl");
		if (existsSync(archive)) {
			copyFileSync(archive, join(ctx.cwd, "checkpoint-archive.jsonl"));
		}
	});
}
