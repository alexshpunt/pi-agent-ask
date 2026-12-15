import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAskCheckpoint } from "./ask-checkpoint.ts";
import { registerAskHistoryTools } from "./ask-history-tools.ts";
import { AskModeController } from "./ask-mode.ts";
import { registerAskModeCommand } from "./ask-mode-command.ts";
import { registerAskSettingsCommand } from "./ask-settings-command.ts";
import { registerAskTool } from "./ask-tool.ts";
import { registerBackgroundAnswerRenderer } from "./background-answer.ts";
import { createBackgroundAskRuntime } from "./background-ask.ts";
import { getAskConfigStore, resetAskConfigStore } from "./config/store.ts";
import { registerExtensionAsk } from "./extension-ask.ts";
import { startAskGuiBridge } from "./gui-bridge.ts";
import { InboxMirror } from "./inbox-mirror.ts";
import { buildOpenForms, createOpenFormsPublisher } from "./open-forms.ts";
import { registerQuestionStatus } from "./program-status.ts";
import {
	createRemoteAskRuntime,
	PI_ASK_COMPLETED_EVENT,
	PI_ASK_STARTED_EVENT,
	PI_ASK_WITHDRAWN_EVENT,
	type RemoteAskStartedEvent,
} from "./remote-ask.ts";
import { registerPendingAskResume } from "./resume-pending-ask.ts";
import { registerWaitForAnswersTool } from "./wait-for-answers-tool.ts";

export default function askExtension(pi: ExtensionAPI) {
	resetAskConfigStore();
	registerAskCheckpoint(pi);
	registerQuestionStatus(pi);
	let formsChanged = () => {
		/* Publisher is attached below. */
	};
	const remoteAsk = createRemoteAskRuntime(pi.events, () => formsChanged());
	pi.on("session_shutdown", () => {
		remoteAsk.disposeAll();
	});
	// Active only when the GUI v2 broker passed its private endpoint; otherwise nothing changes.
	const guiBridge = startAskGuiBridge(pi);
	const backgroundAsk = createBackgroundAskRuntime(pi, remoteAsk, () =>
		formsChanged()
	);
	const openForms = createOpenFormsPublisher(pi.events, () =>
		buildOpenForms(backgroundAsk.queuedRequests(), remoteAsk.pendingFlows())
	);
	formsChanged = openForms.changed;
	formsChanged();
	pi.on("session_shutdown", () => openForms.dispose());
	const inbox = new InboxMirror();
	registerInboxMirror(pi, backgroundAsk, remoteAsk, inbox);
	if (guiBridge) {
		// The same queue, journal, waits and delivery as in the TUI; the GUI only shows the forms (LPT-2300).
		backgroundAsk.attachGui(guiBridge);
	}
	pi.on("session_shutdown", () => removePendingPublisher());
	const removePendingPublisher = pi.events.on(
		"agent:pending-work",
		(value: unknown) => {
			if (!value || typeof value !== "object") {
				return;
			}
			const request = value as { version?: unknown; add?: unknown };
			if (request.version !== 1 || typeof request.add !== "function") {
				return;
			}
			const add = request.add as (
				item: ReturnType<typeof backgroundAsk.pendingWork>[number]
			) => void;
			const queued = backgroundAsk.activeToolCallIds();
			const foreground = remoteAsk
				.pendingFlows()
				.filter((flow) => !(flow.toolCallId && queued.has(flow.toolCallId)))
				.map((flow) => ({
					kind: "question",
					summary: flow.questions.map((question) => question.prompt).join("; "),
					state: "awaiting answer",
					wakes: true,
					wakeOn: "an answer",
					startedAt: flow.createdAt,
				}));
			for (const item of [...backgroundAsk.pendingWork(), ...foreground]) {
				add(item);
			}
		}
	);
	registerBackgroundAnswerRenderer(pi);
	registerExtensionAsk(pi, backgroundAsk);
	const mode = new AskModeController(getAskConfigStore(), (backgroundOnly) => {
		registerQuestionTools();
		if (backgroundOnly) {
			backgroundAsk.interruptWait(
				new Error(
					"wait_for_answers is unavailable in background-only mode. End your turn and receive answers asynchronously."
				)
			);
		}
	});
	const registerQuestionTools = () => {
		registerAskTool(
			pi,
			remoteAsk,
			backgroundAsk,
			() => mode.backgroundOnly,
			inbox
		);
		registerWaitForAnswersTool(pi, backgroundAsk, () => mode.backgroundOnly);
	};
	registerQuestionTools();
	pi.on("session_start", async (_event, ctx) => {
		await mode.initialize(ctx);
		if ((await getAskConfigStore().getConfig()).behaviour.historyTools) {
			registerAskHistoryTools(pi);
		}
	});
	pi.on("context", () => mode.markModelRequest());
	pi.on("session_shutdown", () => mode.endSession());
	registerAskModeCommand(pi, mode);
	registerAskSettingsCommand(pi);
	registerPendingAskResume(pi, remoteAsk, backgroundAsk, inbox);
}

function registerInboxMirror(
	pi: ExtensionAPI,
	backgroundAsk: ReturnType<typeof createBackgroundAskRuntime>,
	remoteAsk: ReturnType<typeof createRemoteAskRuntime>,
	inbox: InboxMirror
): void {
	backgroundAsk.attachInbox(inbox);
	pi.on("session_start", (_event, ctx) => inbox.start(ctx));
	const removeInboxStarted = pi.events.on(PI_ASK_STARTED_EVENT, (value) => {
		if (!value || typeof value !== "object") {
			return;
		}
		const event = value as RemoteAskStartedEvent;
		if (
			event.version !== 1 ||
			!event.flowId ||
			!Array.isArray(event.questions) ||
			(event.toolCallId &&
				backgroundAsk.activeToolCallIds().has(event.toolCallId))
		) {
			return;
		}
		inbox.open({
			id: `foreground:${event.flowId}`,
			title: event.title,
			questions: event.questions,
			background: false,
			submit: (response) => remoteAsk.submit(event.flowId, response).ok,
		});
	});
	const onInboxClosed = (value: unknown) => {
		if (
			!value ||
			typeof value !== "object" ||
			!("flowId" in value) ||
			typeof value.flowId !== "string"
		) {
			return;
		}
		inbox.close(`foreground:${value.flowId}`);
	};
	const removeInboxCompleted = pi.events.on(
		PI_ASK_COMPLETED_EVENT,
		onInboxClosed
	);
	const removeInboxWithdrawn = pi.events.on(
		PI_ASK_WITHDRAWN_EVENT,
		onInboxClosed
	);
	pi.on("session_shutdown", async (event) => {
		removeInboxStarted();
		removeInboxCompleted();
		removeInboxWithdrawn();
		await inbox.shutdown(event.reason === "reload");
	});
}
