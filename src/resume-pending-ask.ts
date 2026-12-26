import type {
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { expandAskCheckpoint } from "./ask-checkpoint.ts";
import {
	appendAskHistoryCompletion,
	findPendingHistoryRequest,
} from "./ask-history.ts";
import { reserveRecoverySurfaces } from "./ask-recovery-order.ts";
import type { AskSurfaceReservation } from "./ask-surface.ts";
import { prepareAsk } from "./ask-tool.ts";
import { successfulResponse } from "./ask-tool-helpers.ts";
import type { BackgroundAskRuntime } from "./background-ask.ts";
import { runInboxForeground } from "./inbox-foreground.ts";
import type { InboxMirror } from "./inbox-mirror.ts";
import {
	appendPendingAskDismissal,
	findPendingAskToolCall,
	type PendingAskToolCall,
} from "./pending-ask.ts";
import type { RemoteAskRuntime } from "./remote-ask.ts";
import type { AskResult } from "./types.ts";
import { runAskFlow } from "./ui/controller.ts";

const REOPEN_REASONS: ReadonlySet<SessionStartEvent["reason"]> = new Set([
	"startup",
	"resume",
	"fork",
]);
const DISMISS_NOTICE = "Unanswered ask_user form dismissed.";

export function registerPendingAskResume(
	pi: ExtensionAPI,
	remoteAsk: RemoteAskRuntime,
	backgroundAsk?: BackgroundAskRuntime,
	inbox?: InboxMirror
): void {
	let generation = new AbortController();
	let pendingAsk: PendingAskToolCall | undefined;
	let foreground: AskSurfaceReservation | undefined;
	const invalidate = () => {
		generation.abort();
		foreground?.cancel();
		foreground = undefined;
		generation = new AbortController();
		pendingAsk = undefined;
	};

	pi.on("session_start", (event, ctx) => {
		invalidate();
		if (ctx.mode === "tui" && REOPEN_REASONS.has(event.reason)) {
			pendingAsk = findPendingAskToolCall(ctx);
		}
	});
	pi.on("resources_discover", (_event, ctx) => {
		const pending = pendingAsk;
		pendingAsk = undefined;
		if (ctx.mode !== "tui") {
			backgroundAsk?.restore(ctx);
			return;
		}
		const surfaces = reserveRecoverySurfaces(
			expandAskCheckpoint(ctx.sessionManager.getBranch()),
			pending
		);
		foreground = surfaces.foreground;
		backgroundAsk?.restore(ctx, surfaces.background);
		if (!backgroundAsk) {
			for (const surface of surfaces.background.values()) {
				surface.cancel();
			}
		}
		if (!pending) {
			return;
		}
		const signal = generation.signal;
		const surface = surfaces.foreground;
		queueMicrotask(() => {
			if (signal.aborted) {
				surface?.cancel();
				return;
			}
			reopenPendingAsk(pi, ctx, pending, remoteAsk, signal, surface, inbox)
				.catch((error: unknown) => {
					if (!signal.aborted) {
						ctx.ui.notify(
							`Could not reopen unanswered ask_user form: ${formatError(error)}`,
							"error"
						);
					}
				})
				.finally(() => surface?.cancel());
		});
	});
	pi.on("session_tree", (_event, ctx) => {
		invalidate();
		backgroundAsk?.restore(ctx);
	});
	pi.on("session_shutdown", invalidate);
}

async function reopenPendingAsk(
	pi: Pick<ExtensionAPI, "appendEntry" | "events" | "sendUserMessage">,
	ctx: ExtensionContext,
	pendingAsk: PendingAskToolCall,
	remoteAsk: RemoteAskRuntime,
	signal: AbortSignal,
	surface?: AskSurfaceReservation,
	inbox?: InboxMirror
): Promise<void> {
	ctx.ui.notify(
		`Reopening unanswered ask_user form: ${pendingAsk.params.questions.length} question(s).`,
		"info"
	);
	const prepared = await prepareAsk(pendingAsk.params, () => false);
	if (!prepared.ok) {
		throw new Error("Recovered question is invalid.");
	}
	const result = await runInboxForeground({
		inbox,
		events: pi.events,
		remote: remoteAsk,
		state: prepared.state,
		toolCallId: pendingAsk.toolCallId,
		signal,
		run: (formSignal) =>
			runAskFlow(ctx, prepared.params, {
				remote: {
					runtime: remoteAsk,
					source: "ask:resume",
					toolCallId: pendingAsk.toolCallId,
				},
				herdrEvents: pi.events,
				signal: formSignal,
				surface,
			}),
	});
	if (signal.aborted) {
		return;
	}

	const requestId = findPendingHistoryRequest(
		expandAskCheckpoint(ctx.sessionManager.getBranch()),
		pendingAsk.toolCallId
	);
	deliverRecoveredAnswer(pi, ctx, {
		requestId,
		toolCallId: pendingAsk.toolCallId,
		result,
	});
}

/** The tool call of the question ended with its process, so the answer goes to the agent as a message. */
export function deliverRecoveredAnswer(
	pi: Pick<ExtensionAPI, "appendEntry" | "sendUserMessage">,
	ctx: ExtensionContext,
	answer: { requestId?: string; result: AskResult; toolCallId: string }
): void {
	const { requestId, result, toolCallId } = answer;
	if (requestId) {
		appendAskHistoryCompletion(pi, {
			requestId,
			result: { ...result, requestId },
		});
	}
	appendPendingAskDismissal(pi, toolCallId);
	if (result.cancelled) {
		ctx.ui.notify(DISMISS_NOTICE, "info");
		return;
	}

	const content = successfulResponse(result).content;
	pi.sendUserMessage(
		content.length === 1 ? content[0].text : content,
		ctx.isIdle() ? undefined : { deliverAs: "followUp" }
	);
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
