import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { InboxMirror } from "./inbox-mirror.ts";
import {
	applyRemoteAskResponse,
	PI_ASK_COMPLETED_EVENT,
	type RemoteAskRuntime,
} from "./remote-ask.ts";
import { toAskResult } from "./state/result.ts";
import type { AskResult, AskState } from "./types.ts";

/** Offer a foreground form while it waits for the terminal surface, too. */
export async function runInboxForeground(input: {
	inbox?: InboxMirror;
	events: ExtensionAPI["events"];
	remote?: RemoteAskRuntime;
	state: AskState;
	toolCallId: string;
	signal?: AbortSignal;
	run(signal: AbortSignal): Promise<AskResult>;
}): Promise<AskResult> {
	if (!(input.inbox && input.remote)) {
		return input.run(input.signal ?? new AbortController().signal);
	}
	const { inbox, remote, state, toolCallId } = input;
	const flowId = `tool:${toolCallId}`;
	const mirrorId = `foreground:${flowId}`;
	const controller = new AbortController();
	const signal = input.signal
		? AbortSignal.any([input.signal, controller.signal])
		: controller.signal;
	let finished = false;
	let resolveInbox!: (result: AskResult) => void;
	const answer = new Promise<AskResult>((resolve) => {
		resolveInbox = resolve;
	});
	const unsubscribe = input.events.on(PI_ASK_COMPLETED_EVENT, (value) => {
		if (
			value &&
			typeof value === "object" &&
			"flowId" in value &&
			value.flowId === flowId
		) {
			finished = true;
		}
	});
	inbox.open({
		id: mirrorId,
		title: state.title,
		questions: state.questions,
		background: false,
		submit(response) {
			if (finished || signal.aborted) {
				return false;
			}
			if (
				remote.pendingFlows().some((flow) => flow.toolCallId === toolCallId)
			) {
				return remote.submit(flowId, response).ok;
			}
			const applied = applyRemoteAskResponse(state, response);
			if (!applied.ok) {
				return false;
			}
			finished = true;
			resolveInbox(toAskResult(applied.state));
			controller.abort();
			return true;
		},
	});
	try {
		return await Promise.race([input.run(signal), answer]);
	} finally {
		finished = true;
		unsubscribe();
		inbox.close(mirrorId);
	}
}
