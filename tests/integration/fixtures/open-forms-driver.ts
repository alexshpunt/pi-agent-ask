import { setTimeout as delay } from "node:timers/promises";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { requestExtensionAsk } from "../../../src/extension-ask.ts";
import {
	PI_ASK_STARTED_EVENT,
	PI_ASK_SUBMIT_EVENT,
	type RemoteAskStartedEvent,
} from "../../../src/remote-ask.ts";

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

// biome-ignore lint/style/noDefaultExport: Pi loads fixture extensions through a default factory.
export default function openFormsDriver(pi: ExtensionAPI): void {
	const snapshots: Snapshot[] = [];
	const started: RemoteAskStartedEvent[] = [];
	let context: ExtensionContext | undefined;
	let scenario: Promise<unknown> | undefined;
	pi.events.on("agent:open-forms", (value) => {
		snapshots.push(structuredClone(value) as Snapshot);
	});
	const request = () => {
		const before = snapshots.length;
		pi.events.emit("agent:open-forms:request", { version: 1 });
		if (snapshots.length !== before + 1) {
			throw new Error(
				"An open-forms request did not emit exactly one snapshot"
			);
		}
		return snapshots.at(-1) as Snapshot;
	};
	const until = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 5000;
		while (!predicate()) {
			if (Date.now() > deadline) {
				throw new Error(message);
			}
			await delay(10);
		}
	};
	const submit = (flowId: string, response: unknown) => {
		pi.events.emit(PI_ASK_SUBMIT_EVENT, {
			version: 1,
			requestId: `submit-${flowId}`,
			flowId,
			response,
		});
	};
	pi.events.on(PI_ASK_STARTED_EVENT, (value) => {
		const flow = value as RemoteAskStartedEvent;
		started.push(flow);
		if (flow.title !== "foreground" || !context) {
			return;
		}
		const ctx = context;
		scenario = (async () => {
			const receipt = await requestExtensionAsk(pi.events, {
				ctx,
				owner: "open-forms-test",
				toolCallId: "background-owner",
				params: {
					title: "background",
					questions: [
						{
							id: "background",
							prompt: "Background question?",
							options: [{ value: "yes", label: "Yes" }],
						},
					],
				},
			});
			if (receipt?.status !== "queued") {
				throw new Error("Background enqueue failed");
			}
			const automaticBoth = snapshots.some(
				(snapshot) => snapshot.forms.length === 2
			);
			const both = request();
			submit(flow.flowId, {
				kind: "answer",
				answers: { foreground: { values: ["yes"] } },
			});
			await until(
				() => started.some((item) => item.title === "background"),
				"Background form did not open"
			);
			const afterAnswer = request();
			const background = started.find((item) => item.title === "background");
			if (!background) {
				throw new Error("Missing background flow");
			}
			submit(background.flowId, { kind: "cancel" });
			await until(
				() => request().forms.length === 0,
				"Background form did not close"
			);
			return { both, afterAnswer, empty: request(), receipt, automaticBoth };
		})();
	});
	pi.registerTool({
		name: "open_forms_probe",
		label: "Open forms probe",
		description: "Inspect the open forms integration events.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("arm"),
				Type.Literal("result"),
				Type.Literal("snapshot"),
				Type.Literal("cancel"),
			]),
		}),
		async execute(_id, { action }, _signal, _update, ctx) {
			if (action === "arm") {
				context = ctx;
			}
			if (action === "cancel") {
				await until(
					() => started.some((form) => form.title === "recovered"),
					"Recovered form did not open"
				);
				const flow = started.find((form) => form.title === "recovered");
				if (!flow) {
					throw new Error("Missing recovered form");
				}
				submit(flow.flowId, { kind: "cancel" });
				await until(
					() => request().forms.length === 0,
					"Recovered form did not close"
				);
			}
			const result = action === "result" ? await scenario : undefined;
			const snapshot = request();
			return {
				content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
				details: { snapshot, snapshots, result },
			};
		},
	});
}
