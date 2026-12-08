import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
import { registerQuestionStatus } from "./program-status.ts";
import { createRemoteAskRuntime } from "./remote-ask.ts";
import { registerPendingAskResume } from "./resume-pending-ask.ts";
import { registerWaitForAnswersTool } from "./wait-for-answers-tool.ts";

export default function askExtension(pi: ExtensionAPI) {
	resetAskConfigStore();
	registerQuestionStatus(pi);
	const remoteAsk = createRemoteAskRuntime(pi.events);
	pi.on("session_shutdown", () => {
		remoteAsk.disposeAll();
	});
	// Active only when the GUI v2 broker passed its private endpoint; otherwise nothing changes.
	const guiBridge = startAskGuiBridge(pi);
	const backgroundAsk = createBackgroundAskRuntime(pi, remoteAsk);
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
		registerAskTool(pi, remoteAsk, backgroundAsk, () => mode.backgroundOnly);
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
	registerPendingAskResume(pi, remoteAsk, backgroundAsk);
}
