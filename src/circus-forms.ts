import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { expandAskCheckpoint } from "./ask-checkpoint.ts";
import { findOpenHistoryRequest } from "./ask-history.ts";
import { validateParams } from "./ask-tool-helpers.ts";
import type { BackgroundAskRuntime } from "./background-ask.ts";
import {
	type ExternalAskConnection,
	type ExternalAskProvider,
	ExternalAskUnavailable,
	PI_ASK_EXTERNAL_UI_EVENT,
} from "./external-ui.ts";
import type { GuiQueueListener, GuiQueuePresenter } from "./gui-queue.ts";
import { type ProcessEnd, ProcessEndWatch } from "./process-end.ts";
import {
	applyRemoteAskResponse,
	parseRemoteResponse,
	type RemoteAskRuntime,
	type RemoteAskSubmitResolution,
} from "./remote-ask.ts";
import { deliverRecoveredAnswer } from "./resume-pending-ask.ts";
import { toAskResult } from "./state/result.ts";

/** Circus emits these in Pi when it switches an extension, and when the extension sends data from the window. */
export const CIRCUS_SWITCH_EVENT = "circus:switch";
export const CIRCUS_DATA_EVENT = "circus:data";

/** `circus.name` in package.json. */
const NAME = "ask-user";
/** `circus/index.js` sends the answers with this type. */
const ANSWER = "ask:answer";

const SwitchSchema = Type.Object({
	name: Type.Literal(NAME),
	on: Type.Boolean(),
});
const AnswerSchema = Type.Object({
	name: Type.Literal(NAME),
	type: Type.Literal(ANSWER),
	data: Type.Object({ requestId: Type.String(), response: Type.Unknown() }),
});

type CircusPi = Pick<
	ExtensionAPI,
	"appendEntry" | "events" | "on" | "sendUserMessage"
>;

/**
 * Forms in Circus. Its window reads the open questions from the journal entries of the session, so nothing here sends
 * them. This class only lets the questions wait while the form is on, and takes the answers.
 */
class CircusForms implements GuiQueuePresenter {
	private readonly pi: CircusPi;
	private readonly remoteAsk: RemoteAskRuntime;
	private readonly backgroundAsk: BackgroundAskRuntime;
	private readonly processEnd: ProcessEnd;
	private context?: ExtensionContext;
	/** Aborted when the form goes off. Absent while it is off. */
	private shown?: AbortController;
	private listener?: GuiQueueListener;
	private waitId?: string;

	constructor(
		pi: CircusPi,
		remoteAsk: RemoteAskRuntime,
		backgroundAsk: BackgroundAskRuntime,
		processEnd: ProcessEnd
	) {
		this.pi = pi;
		this.processEnd = processEnd;
		this.remoteAsk = remoteAsk;
		this.backgroundAsk = backgroundAsk;
	}

	get connected(): boolean {
		return this.shown !== undefined;
	}

	setContext(context: ExtensionContext): void {
		this.context = context;
	}

	turn(on: boolean): void {
		if (on === this.connected) {
			return;
		}
		if (on) {
			this.processEnd.watch();
			this.shown = new AbortController();
			this.backgroundAsk.attachGui(this);
			this.listener?.onConnected();
			return;
		}
		const shown = this.shown;
		this.shown = undefined;
		shown?.abort();
		this.backgroundAsk.closeGuiForms();
	}

	dispose(): void {
		this.processEnd.dispose();
	}

	/** The window shows all open questions together, so a question does not wait for the one before it. */
	provider(): ExternalAskProvider | undefined {
		const off = this.shown?.signal;
		return (
			off && {
				id: "circus",
				version: 1,
				concurrent: true,
				isLeaving: () => this.processEnd.isNear,
				open: ({ signal }) =>
					new Promise((_resolve, reject) => {
						const remove = () => reject(new ExternalAskUnavailable());
						if (off.aborted) {
							remove();
						}
						off.addEventListener("abort", remove, { once: true, signal });
					}),
			}
		);
	}

	answer(requestId: string, data: unknown): void {
		const answered = this.submit(requestId, data);
		if (!answered.ok) {
			this.context?.ui.notify(
				`The answer was not accepted: ${answered.message}`,
				"error"
			);
		}
	}

	private submit(requestId: string, data: unknown): RemoteAskSubmitResolution {
		const parsed = parseRemoteResponse(data);
		if (!parsed.ok) {
			return { ok: false, error: "invalid_answer", message: parsed.message };
		}
		const context = this.context;
		const session = context?.sessionManager;
		// The window shows the questions of all branches.
		const request =
			session &&
			findOpenHistoryRequest(
				[...session.getEntries(), ...expandAskCheckpoint(session.getBranch())],
				requestId
			);
		if (!(context && request)) {
			return {
				ok: false,
				error: "flow_not_found",
				message: "The question is not open.",
			};
		}
		const flow = this.remoteAsk
			.pendingFlows()
			.find((item) => item.toolCallId === request.toolCallId);
		if (flow) {
			return this.remoteAsk.submit(flow.flowId, parsed.response);
		}
		// Pi stopped while the question waited: see ExternalAskLeft.
		const validation = validateParams(request, { presentSingleAsMulti: false });
		if (!validation.ok) {
			return {
				ok: false,
				error: "invalid_request",
				message: "The stored question is invalid.",
			};
		}
		const applied = applyRemoteAskResponse(validation.state, parsed.response);
		if (applied.ok) {
			deliverRecoveredAnswer(this.pi, context, {
				requestId,
				toolCallId: request.toolCallId,
				result: toAskResult(applied.state),
			});
		}
		return applied;
	}

	onUserMessage(): void {
		if (this.waitId) {
			this.listener?.onUserMessage(this.waitId);
		}
	}

	listen(listener: GuiQueueListener): () => void {
		this.listener = listener;
		return () => {
			this.listener = undefined;
		};
	}

	setWait(waitId: string | undefined): void {
		this.waitId = waitId;
	}

	present(): void {
		/* The window shows the journal entry. */
	}

	setAside(): void {
		/* A question beside the chat blocks nothing, so the window does not hide it. */
	}

	withdraw(): void {
		/* The window shows a question until its outcome is in the journal. */
	}
}

/** Inactive until Circus sends the first switch, so the terminal and GUI v2 do not change. */
export function registerCircusForms(
	pi: CircusPi,
	remoteAsk: RemoteAskRuntime,
	backgroundAsk: BackgroundAskRuntime,
	processEnd: ProcessEnd = new ProcessEndWatch()
): void {
	const forms = new CircusForms(pi, remoteAsk, backgroundAsk, processEnd);
	const stops = [
		pi.events.on(CIRCUS_SWITCH_EVENT, (data) => {
			if (Value.Check(SwitchSchema, data)) {
				forms.turn(data.on);
			}
		}),
		pi.events.on(CIRCUS_DATA_EVENT, (data) => {
			if (Value.Check(AnswerSchema, data)) {
				forms.answer(data.data.requestId, data.data.response);
			}
		}),
		pi.events.on(PI_ASK_EXTERNAL_UI_EVENT, (data) => {
			const provider = forms.provider();
			if (provider) {
				(data as ExternalAskConnection).connect(provider);
			}
		}),
	];
	pi.on("session_start", (_event, ctx) => forms.setContext(ctx));
	pi.on("input", (event) => {
		if (event.source === "rpc") {
			forms.onUserMessage();
		}
	});
	pi.on("session_shutdown", () => {
		for (const stop of stops) {
			stop();
		}
		forms.dispose();
	});
}
