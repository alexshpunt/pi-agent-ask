import { randomUUID } from "node:crypto";
import type {
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { expandAskCheckpoint } from "./ask-checkpoint.ts";
import type { AskDraft } from "./ask-draft.ts";
import { appendAskHistoryCompletion } from "./ask-history.ts";
import {
	type AskSurfaceReservation,
	reserveAskSurface,
} from "./ask-surface.ts";
import {
	formatNonInteractiveMessage,
	validateParams,
} from "./ask-tool-helpers.ts";
import { formatQueuedAnswer } from "./background-answer.ts";
import {
	ASK_ANSWER_MESSAGE,
	ASK_COMPLETED_ENTRY,
	ASK_DRAFT_ENTRY,
	ASK_GUI_DRAFT_ENTRY,
	ASK_QUEUE_UI_ENTRY,
	ASK_QUEUED_ENTRY,
	getDeliveredRequestIds,
	type QueuedAnswer,
	type QueuedRequest,
	restoreQueuedRequests,
	restoreQueueHidden,
	type WaitForAnswersResult,
} from "./background-ask-state.ts";
import { type FileContextSources, guiQuestions } from "./context-files.ts";
import {
	type ExtensionAskAnsweredEvent,
	PI_ASK_ANSWERED_EVENT,
} from "./extension-ask.ts";
import type { GuiQueuePresenter } from "./gui-queue.ts";
import { beginUserWait } from "./herdr-wait-state.ts";
import { imageContent } from "./images.ts";
import type { InboxMirror } from "./inbox-mirror.ts";
import { queuedFlowId } from "./queued-flow-id.ts";
import {
	applyRemoteAskResponse,
	type RemoteAskFlowHandle,
	type RemoteAskResponse,
	type RemoteAskRuntime,
	type RemoteAskSubmitResolution,
} from "./remote-ask.ts";
import { toAskResult } from "./state/result.ts";
import type { AskParams, AskState } from "./types.ts";
import { runAskFlow } from "./ui/controller.ts";
import type { PersistentAskHandle } from "./ui/persistent-ask.ts";
import { waitForEditor } from "./ui/wait-for-editor.ts";

interface Waiter {
	cleanup: () => void;
	id: string;
	reject: (error: Error) => void;
	requestIds: Set<string>;
	resolve: (result: WaitForAnswersResult) => void;
}

/** Owns one active branch's forms. Answers are routed to either a wait or a transcript message. */
export class BackgroundAskRuntime {
	private context?: ExtensionContext;
	private generation = new AbortController();
	// Pi emits turn_start before persisting the custom message that wakes an idle agent.
	private readonly pendingIdleDelivery = new Set<string>();
	private readonly pi: ExtensionAPI;
	private readonly onChange: () => void;
	private pumping = false;
	private hidden = false;
	private panel?: PersistentAskHandle;
	private activeRequestId?: string;
	private readonly draftSignatures = new Map<string, string>();
	private readonly remoteAsk?: RemoteAskRuntime;
	private inbox?: InboxMirror;
	private requests: QueuedRequest[] = [];
	/** Delivered IDs remain reserved even when their full queue records are compacted. */
	private deliveredRequestIds = new Set<string>();
	private readonly surfaces = new Map<string, AskSurfaceReservation>();
	private readonly routed = new Set<string>();
	private readonly executionOwners = new Map<string, string | undefined>();
	private waiter?: Waiter;
	/** GUI v2 (LPT-2300): shows the forms instead of a TUI panel. Absent in a TUI session. */
	private gui?: GuiQueuePresenter;
	private stopListeningToGui?: () => void;
	private readonly guiForms = new Map<
		string,
		{ flow: RemoteAskFlowHandle; state: AskState }
	>();
	private readonly guiDraftSignatures = new Map<string, string>();
	private endWaitingStatus?: () => void;
	private endQueueStatus?: () => void;
	private stopWaitingForEditor?: () => void;

	constructor(
		pi: ExtensionAPI,
		remoteAsk?: RemoteAskRuntime,
		onChange: () => void = () => {
			/* No observer. */
		}
	) {
		this.pi = pi;
		this.remoteAsk = remoteAsk;
		this.onChange = onChange;
	}

	queuedRequests(): readonly QueuedRequest[] {
		return this.requests;
	}

	attachInbox(inbox: InboxMirror): void {
		this.inbox = inbox;
		for (const request of this.requests) {
			this.mirrorRequest(request);
		}
	}

	private mirrorRequest(request: QueuedRequest): void {
		if (request.completion || !this.inbox) {
			return;
		}
		const validation = validateParams(request.params, {
			presentSingleAsMulti: request.presentSingleAsMulti,
		});
		if (!validation.ok) {
			return;
		}
		this.inbox.open({
			id: `queue:${request.requestId}`,
			title: validation.state.title,
			questions: validation.state.questions,
			background: true,
			submit: (response) => this.submitInbox(request, response),
		});
	}

	private submitInbox(
		request: QueuedRequest,
		response: RemoteAskResponse
	): boolean {
		if (request.completion) {
			return false;
		}
		const gui = this.guiForms.get(request.requestId);
		if (gui) {
			return this.remoteAsk?.submit(gui.flow.flowId, response).ok ?? false;
		}
		if (this.activeRequestId === request.requestId) {
			return (
				this.remoteAsk?.submit(
					`tool:${request.toolCallId ?? request.requestId}`,
					response
				).ok ?? false
			);
		}
		const validation = validateParams(request.params, {
			presentSingleAsMulti: request.presentSingleAsMulti,
		});
		if (!validation.ok) {
			return false;
		}
		const applied = applyRemoteAskResponse(validation.state, response);
		if (!applied.ok) {
			return false;
		}
		this.surfaces.get(request.requestId)?.cancel();
		this.complete(request, {
			requestId: request.requestId,
			result: toAskResult(applied.state),
			...(request.parentToolCallId
				? { parentToolCallId: request.parentToolCallId }
				: {}),
		});
		return true;
	}

	activeToolCallIds(): Set<string> {
		return new Set(
			this.requests
				.filter((request) => !request.completion)
				.map((request) => request.toolCallId ?? request.requestId)
		);
	}

	pendingWork() {
		return this.requests
			.filter((request) => !request.completion)
			.map((request) => ({
				kind: "question",
				...((request.toolCallId ?? request.requestId)
					? { flowId: queuedFlowId(request) }
					: {}),
				summary: request.params.questions
					.map((question) => question.prompt)
					.join("; "),
				state: request.owner
					? "awaiting answer (owner controls delivery)"
					: "awaiting answer",
				wakes: request.owner ? null : true,
				...(!request.owner && { wakeOn: "an answer" }),
				startedAt: Number.isFinite(request.startedAt)
					? request.startedAt
					: Date.now(),
			}));
	}

	/** Track actual execution ancestry, never deriving ownership from the call ID's spelling. */
	trackExecution(event: {
		toolCallId: string;
		parentToolCallId?: string;
	}): void {
		this.executionOwners.set(
			event.toolCallId,
			event.parentToolCallId
				? this.executionOwners.get(event.parentToolCallId)
				: event.toolCallId
		);
	}

	/** Release completed execution ancestry; queued requests already hold their root. */
	forgetExecution(toolCallId: string): void {
		this.executionOwners.delete(toolCallId);
	}

	// GUI v2 (LPT-2300) -------------------------------------------------------------------------

	/** Show the queue in a GUI. The runtime keeps owning forms, journal, waits and delivery; the presenter only shows them. */
	attachGui(presenter: GuiQueuePresenter): void {
		this.stopListeningToGui?.();
		this.gui = presenter;
		presenter.setWait(this.waiter?.id);
		this.stopListeningToGui = presenter.listen({
			onConnected: () => this.syncGui(),
			onAside: (aside) => this.guiAside(aside),
			onUserMessage: (id) => {
				if (this.waiter?.id === id) {
					this.onUserInput();
				}
			},
		});
	}

	/** Whether a background form can be shown now: in the TUI always, elsewhere only through a connected GUI. */
	canPresent(ctx: Pick<ExtensionContext, "mode">): boolean {
		return ctx.mode === "tui" || Boolean(this.gui?.connected);
	}

	/** True when forms of a non-TUI session are shown by a GUI (even while its channel is briefly down). */
	get guiAttached(): boolean {
		return this.gui !== undefined;
	}

	private guiAside(aside: boolean): void {
		if (aside) {
			this.defer("hidden");
			return;
		}
		this.setHidden(false);
	}

	/** Present every pending form that the GUI does not show yet, and the queue's visibility. Idempotent. */
	private syncGui(): void {
		const gui = this.gui;
		if (!(gui?.connected && this.remoteAsk && this.context)) {
			return;
		}
		gui.setAside(this.hidden);
		for (const request of this.requests) {
			if (!(request.completion || this.guiForms.has(request.requestId))) {
				this.presentGuiForm(gui, this.remoteAsk, request);
			}
		}
	}

	private presentGuiForm(
		gui: GuiQueuePresenter,
		remoteAsk: RemoteAskRuntime,
		request: QueuedRequest
	): void {
		const validation = validateParams(request.params, {
			presentSingleAsMulti: request.presentSingleAsMulti,
		});
		if (!validation.ok) {
			return;
		}
		const { state } = validation;
		const toolCallId = request.toolCallId ?? request.requestId;
		const flow = remoteAsk.startFlow({
			source: "tool",
			toolCallId,
			title: state.title,
			questions: state.questions,
			onSubmit: (response) => this.submitGui(request, response),
		});
		this.guiForms.set(request.requestId, { flow, state });
		gui.present({
			flowId: flow.flowId,
			requestId: request.requestId,
			toolCallId,
			title: state.title,
			questions: guiQuestions(state.questions, request.contextSources),
			draft: request.guiDraft,
			onDraft: (draft) => this.saveGuiDraft(request, draft),
		});
	}

	/** The GUI's answer or cancellation, validated by the shared remote rules and routed once like any queued answer. */
	private submitGui(
		request: QueuedRequest,
		response: RemoteAskResponse
	): RemoteAskSubmitResolution {
		const form = this.guiForms.get(request.requestId);
		if (!form || request.completion) {
			return {
				ok: false,
				error: "flow_not_found",
				message: "Ask flow is not active.",
			};
		}
		const applied = applyRemoteAskResponse(form.state, response);
		if (!applied.ok) {
			return applied;
		}
		const result = toAskResult(applied.state);
		this.guiForms.delete(request.requestId);
		this.guiDraftSignatures.delete(request.requestId);
		// Journal and route first (answers are never prompts), then let the bridge close the flow.
		this.complete(request, {
			requestId: request.requestId,
			result,
			...(request.parentToolCallId
				? { parentToolCallId: request.parentToolCallId }
				: {}),
		});
		form.flow.complete(result);
		return { ok: true };
	}

	private saveGuiDraft(request: QueuedRequest, draft: unknown): void {
		if (request.completion) {
			return;
		}
		const signature = JSON.stringify(draft);
		if (this.guiDraftSignatures.get(request.requestId) === signature) {
			return;
		}
		this.guiDraftSignatures.set(request.requestId, signature);
		request.guiDraft = draft;
		this.pi.appendEntry(ASK_GUI_DRAFT_ENTRY, {
			requestId: request.requestId,
			draft,
		});
	}

	/** Take every form back from the GUI without an outcome; the journal keeps them. */
	private withdrawGui(): void {
		if (!this.guiForms.size) {
			return;
		}
		const flowIds = [...this.guiForms.values()].map(({ flow }) => flow.flowId);
		for (const { flow } of this.guiForms.values()) {
			flow.dispose();
		}
		this.guiForms.clear();
		this.guiDraftSignatures.clear();
		this.gui?.withdraw(flowIds);
	}

	/**
	 * The user turned the forms off. A working agent gets each open question back and asks it in its message. An idle agent
	 * is not woken: its questions stay open until the forms return.
	 */
	closeGuiForms(): void {
		const open = [...this.guiForms];
		this.withdrawGui();
		if (!this.context || this.context.isIdle()) {
			return;
		}
		for (const [requestId, { state }] of open) {
			const request = this.requests.find(
				(item) => item.requestId === requestId
			);
			if (request) {
				this.complete(request, {
					requestId,
					error: formatNonInteractiveMessage(state),
					...(request.parentToolCallId
						? { parentToolCallId: request.parentToolCallId }
						: {}),
				});
			}
		}
	}

	/** Persist before returning. Background forms do not own the agent's abort signal. */
	enqueue(
		requestId: string,
		params: AskParams,
		ctx: ExtensionContext,
		presentSingleAsMulti: boolean,
		toolCallId?: string,
		owner?: string,
		contextSources?: FileContextSources
	) {
		this.context ??= ctx;
		const parentToolCallId = toolCallId
			? this.executionOwners.get(toolCallId)
			: undefined;
		if (
			!(
				this.deliveredRequestIds.has(requestId) ||
				this.requests.some((request) => request.requestId === requestId)
			)
		) {
			this.pi.appendEntry(ASK_QUEUED_ENTRY, {
				version: 1,
				requestId,
				...(toolCallId ? { toolCallId } : {}),
				...(parentToolCallId ? { parentToolCallId } : {}),
				...(owner ? { owner } : {}),
				contextSources,
				params,
				presentSingleAsMulti,
			});
			const request: QueuedRequest = {
				startedAt: Date.now(),
				requestId,
				toolCallId,
				parentToolCallId,
				owner,
				contextSources,
				params,
				presentSingleAsMulti,
				delivered: false,
			};
			this.requests.push(request);
			this.onChange();
			if (!this.hidden && ctx.mode === "tui") {
				this.surfaces.set(requestId, reserveAskSurface());
			}
			this.waiter?.requestIds.add(requestId);
			this.mirrorRequest(request);
		}
		this.updateStatus();
		this.syncGui();
		this.start();
		return {
			status: "queued" as const,
			requestId,
			questionIds: params.questions.map((question) => question.id),
			pendingRequests: this.pendingCount(),
		};
	}

	/** Verify routed claims against finalized transcript entries before the next model turn. */
	reconcileDelivery(ctx: ExtensionContext): void {
		const delivered = getDeliveredRequestIds(
			expandAskCheckpoint(ctx.sessionManager.getBranch())
		);
		this.deliveredRequestIds = delivered;
		for (const request of this.requests) {
			request.delivered = delivered.has(request.requestId);
			if (request.delivered) {
				this.pendingIdleDelivery.delete(request.requestId);
			}
		}
		this.routed.clear();
	}

	/** Count unfinished forms, not previously completed answers. */
	pendingCount(): number {
		return this.requests.filter((request) => !request.completion).length;
	}

	/** No built-in timeout. Abort stops only this wait, never the queued forms. */
	wait(signal: AbortSignal | undefined): Promise<WaitForAnswersResult> {
		if (signal?.aborted) {
			return Promise.reject(waitInterrupted());
		}
		if (this.waiter) {
			return Promise.reject(
				new Error("Another wait_for_answers call is already waiting.")
			);
		}
		return new Promise((resolve, reject) => {
			const abort = () => {
				this.setWaitingStatus(false);
				this.waiter = undefined;
				signal?.removeEventListener("abort", abort);
				reject(waitInterrupted());
				this.deliverIdle();
			};
			this.waiter = {
				id: randomUUID(),
				requestIds: new Set(
					this.requests
						.filter(
							(request) => !(request.completion && this.isRouted(request))
						)
						.map((request) => request.requestId)
				),
				resolve,
				reject,
				cleanup: () => signal?.removeEventListener("abort", abort),
			};
			signal?.addEventListener("abort", abort, { once: true });
			this.finishWait();
			if (this.waiter) {
				this.setWaitingStatus(true);
			}
		});
	}

	/** Hiding the UI releases only the wait, never its unanswered requests. */
	defer(reason: "hidden" | "user_message"): void {
		this.setHidden(true);
		if (!this.waiter) {
			return;
		}
		const current = this.waiter;
		this.waiter = undefined;
		current.cleanup();
		this.setWaitingStatus(false);
		const waiting = this.requests.filter((request) =>
			current.requestIds.has(request.requestId)
		);
		const results = waiting.flatMap((request) =>
			request.completion && !this.isRouted(request) ? [request.completion] : []
		);
		for (const result of results) {
			this.routed.add(result.requestId);
		}
		current.resolve({
			status: "deferred",
			reason,
			requestIds: [...current.requestIds],
			pendingRequestIds: waiting
				.filter((request) => !request.completion)
				.map((request) => request.requestId),
			results,
		});
	}

	/** Reopen the FIFO queue without replacing or clearing the ordinary editor. */
	open(ctx: ExtensionContext): void {
		this.context ??= ctx;
		if (!this.pendingCount()) {
			ctx.ui.notify("No pending questionnaires.", "info");
			return;
		}
		this.setHidden(false);
		this.panel?.focus();
		this.start();
	}

	onUserInput(): void {
		if (this.waiter) {
			this.defer("user_message");
		}
	}

	private setHidden(hidden: boolean): void {
		if (this.hidden === hidden) {
			return;
		}
		this.hidden = hidden;
		this.pi.appendEntry(ASK_QUEUE_UI_ENTRY, { hidden });
		this.panel?.setHidden(hidden);
		this.gui?.setAside(hidden);
		for (const request of this.requests) {
			if (
				// A GUI's forms hold no TUI surface; a reservation here would block every later foreground form.
				this.context?.mode !== "tui" ||
				request.completion ||
				(request.requestId === this.activeRequestId && this.panel)
			) {
				continue;
			}
			if (hidden) {
				this.surfaces.get(request.requestId)?.cancel();
				this.surfaces.delete(request.requestId);
			} else if (!this.surfaces.has(request.requestId)) {
				this.surfaces.set(request.requestId, reserveAskSurface());
			}
		}
		this.updateStatus();
	}

	private saveDraft(
		request: QueuedRequest,
		draft: AskDraft,
		signal: AbortSignal
	): void {
		if (
			signal.aborted ||
			request.completion ||
			draft.state.completed ||
			draft.state.cancelled
		) {
			return;
		}
		const signature = JSON.stringify(draft);
		if (this.draftSignatures.get(request.requestId) === signature) {
			return;
		}
		request.draft = draft;
		this.draftSignatures.set(request.requestId, signature);
		this.pi.appendEntry(ASK_DRAFT_ENTRY, {
			requestId: request.requestId,
			draft,
		});
	}

	private setWaitingStatus(active: boolean): void {
		this.gui?.setWait(active ? this.waiter?.id : undefined);
		if (active) {
			this.endWaitingStatus ??= beginUserWait(
				this.pi.events,
				"Waiting for user answers"
			);
			return;
		}
		this.endWaitingStatus?.();
		this.endWaitingStatus = undefined;
	}

	/** Stop explicit waiting without removing requests or aborting agent work. */
	interruptWait(error: Error): void {
		const waiter = this.waiter;
		if (!waiter) {
			return;
		}
		this.waiter = undefined;
		waiter.cleanup();
		this.setWaitingStatus(false);
		waiter.reject(error);
	}
	/** Rebuild from the current branch and invalidate every older surface and callback. */
	restore(
		ctx: ExtensionContext,
		surfaces?: ReadonlyMap<string, AskSurfaceReservation>
	): void {
		this.dispose();
		this.generation = new AbortController();
		this.context = ctx;
		const branch = expandAskCheckpoint(ctx.sessionManager.getBranch());
		this.requests = restoreQueuedRequests(branch);
		this.onChange();
		this.deliveredRequestIds = getDeliveredRequestIds(branch);
		this.inbox?.reconcile(
			"queue:",
			new Set(
				this.requests
					.filter((request) => !request.completion)
					.map((request) => `queue:${request.requestId}`)
			)
		);
		for (const request of this.requests) {
			this.mirrorRequest(request);
		}
		this.hidden = restoreQueueHidden(
			expandAskCheckpoint(ctx.sessionManager.getBranch())
		);
		this.routed.clear();
		if (ctx.mode !== "tui") {
			if (this.gui) {
				this.syncGui();
				const signal = this.generation.signal;
				queueMicrotask(() => {
					if (!signal.aborted) {
						this.deliverIdle();
					}
				});
			}
			return;
		}
		for (const request of this.requests) {
			if (!(request.completion || this.hidden)) {
				this.surfaces.set(
					request.requestId,
					surfaces?.get(request.requestId) ?? reserveAskSurface()
				);
			}
		}
		this.updateStatus();
		const signal = this.generation.signal;
		if (this.pendingCount()) {
			this.stopWaitingForEditor = waitForEditor(ctx, () => {
				this.stopWaitingForEditor = undefined;
				if (!signal.aborted) {
					this.start();
				}
			});
		}
		queueMicrotask(() => {
			if (!signal.aborted) {
				this.deliverIdle();
			}
		});
	}

	/** Idempotent lifecycle cleanup. Persisted requests remain available for recovery. */
	dispose(): void {
		this.stopWaitingForEditor?.();
		this.stopWaitingForEditor = undefined;
		this.withdrawGui();
		this.generation.abort();
		for (const surface of this.surfaces.values()) {
			surface.cancel();
		}
		this.surfaces.clear();
		this.endQueueStatus?.();
		this.endQueueStatus = undefined;
		this.pendingIdleDelivery.clear();
		this.executionOwners.clear();
		this.draftSignatures.clear();
		this.panel = undefined;
		this.activeRequestId = undefined;
		if (this.waiter) {
			this.setWaitingStatus(false);
			this.waiter.cleanup();
			this.waiter.reject(waitInterrupted());
			this.waiter = undefined;
		}
		if (this.context?.mode === "tui") {
			this.context.ui.setWidget("ask:pending", undefined);
		}
		this.context = undefined;
		this.pumping = false;
	}

	/** Add ready answers at Pi's atomic turn boundary, never inside a tool call/result pair. */
	deliverBoundary(
		event: { entries: SessionBoundaryDraft[] },
		ctx: ExtensionContext
	): BoundaryResult | undefined {
		if (ctx.mode !== "tui" && !this.gui) {
			return;
		}
		const answers = this.readyAnswers();
		if (!answers.length) {
			return;
		}
		for (const answer of answers) {
			this.routed.add(answer.requestId);
		}
		return {
			entries: [
				...event.entries,
				...answers.map((answer) => ({
					type: "custom_message" as const,
					...answerMessage(answer),
				})),
			],
			continue: answers.some(wakesAgent),
		};
	}

	private isRouted(request: QueuedRequest): boolean {
		return (
			request.delivered ||
			this.routed.has(request.requestId) ||
			this.pendingIdleDelivery.has(request.requestId)
		);
	}

	private readyAnswers(): QueuedAnswer[] {
		return this.requests.flatMap((request) =>
			request.completion &&
			!this.isRouted(request) &&
			!this.waiter?.requestIds.has(request.requestId)
				? [request.completion]
				: []
		);
	}

	/** Wake only a fully settled agent; an active signal rules out transient idle reports. */
	deliverIdle(): void {
		if (!this.context?.isIdle() || this.context.signal) {
			return;
		}
		for (const answer of this.readyAnswers()) {
			this.pendingIdleDelivery.add(answer.requestId);
			const triggerTurn = wakesAgent(answer);
			this.pi.sendMessage(answerMessage(answer), { triggerTurn });
			// Cancelled and quiet answers are context only; the first other answer starts a turn.
			if (triggerTurn) {
				break;
			}
		}
	}

	private updateStatus(): void {
		const pending = this.pendingCount();
		// Acquire only after mounting; keep the owner through FIFO panel handoffs.
		if (
			pending &&
			!this.hidden &&
			(this.panel?.isVisible() || this.endQueueStatus)
		) {
			this.endQueueStatus ??= beginUserWait(
				this.pi.events,
				"Questions awaiting your response"
			);
		} else {
			this.endQueueStatus?.();
			this.endQueueStatus = undefined;
		}
		this.updatePendingWidget();
	}

	private updatePendingWidget(): void {
		if (this.context?.mode !== "tui") {
			return;
		}
		const questions = this.requests.reduce(
			(count, request) =>
				count + (request.completion ? 0 : request.params.questions.length),
			0
		);
		this.context.ui.setWidget(
			"ask:pending",
			questions
				? (_tui, theme) => ({
						render: (width) => [
							truncateToWidth(
								theme.fg(
									"dim",
									`${questions} question${questions === 1 ? "" : "s"} waiting${this.hidden ? " · /ask-queue to reopen" : ""}`
								),
								width
							),
						],
						invalidate: () => undefined,
					})
				: undefined,
			{ placement: "belowEditor" }
		);
	}

	private finishWait(): void {
		if (!this.waiter) {
			return;
		}
		const waiting = this.requests.filter((request) =>
			this.waiter?.requestIds.has(request.requestId)
		);
		if (waiting.some((request) => !request.completion)) {
			return;
		}
		const current = this.waiter;
		this.waiter = undefined;
		current.cleanup();
		this.setWaitingStatus(false);
		const results = waiting.flatMap((request) =>
			request.completion && !this.isRouted(request) ? [request.completion] : []
		);
		for (const result of results) {
			this.routed.add(result.requestId);
		}
		current.resolve({
			status: "complete",
			requestIds: [...current.requestIds],
			results,
		});
	}

	private async completeForm(
		ctx: ExtensionContext,
		request: QueuedRequest,
		signal: AbortSignal
	): Promise<QueuedAnswer> {
		const runtime = this;
		try {
			const result = await runAskFlow(ctx, request.params, {
				abortOnCancel: false,
				background: {
					get surface() {
						return runtime.surfaces.get(request.requestId);
					},
					get hidden() {
						return runtime.hidden;
					},
					draft: request.draft,
					onHandle: (handle) => {
						if (signal.aborted) {
							return;
						}
						this.panel = handle;
						this.updateStatus();
					},
					onHiddenChange: (hidden) => {
						if (!signal.aborted) {
							this.setHidden(hidden);
						}
					},
					onDefer: () => {
						if (!signal.aborted) {
							this.defer("hidden");
						}
					},
					onDraft: (draft) => this.saveDraft(request, draft, signal),
				},
				signal,
				presentSingleAsMulti: request.presentSingleAsMulti,
				herdrEvents: this.pi.events,
				remote: this.remoteAsk
					? {
							runtime: this.remoteAsk,
							source: "tool",
							toolCallId: request.toolCallId ?? request.requestId,
						}
					: undefined,
			});
			return { requestId: request.requestId, result };
		} catch (error) {
			return {
				requestId: request.requestId,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			if (!signal.aborted) {
				this.surfaces.get(request.requestId)?.cancel();
			}
		}
	}

	private async pump(signal: AbortSignal): Promise<void> {
		if (this.pumping || !this.context || this.context.mode !== "tui") {
			return;
		}
		this.pumping = true;
		const ctx = this.context;
		try {
			while (!signal.aborted) {
				const request = this.requests.find((item) => !item.completion);
				if (!request) {
					break;
				}
				this.activeRequestId = request.requestId;
				const answered: QueuedAnswer = {
					...(await this.completeForm(ctx, request, signal)),
					...(request.parentToolCallId
						? { parentToolCallId: request.parentToolCallId }
						: {}),
				};
				if (signal.aborted) {
					return;
				}
				this.complete(request, answered);
			}
		} finally {
			if (signal === this.generation.signal) {
				this.pumping = false;
			}
		}
	}

	/** Journal the outcome, let its owner decide on quiet delivery, then route it. */
	private complete(request: QueuedRequest, answered: QueuedAnswer): void {
		if (request.completion) {
			return;
		}
		this.inbox?.close(`queue:${request.requestId}`);
		appendAskHistoryCompletion(this.pi, answered);
		const completion = this.emitAnswered(request, answered)
			? { ...answered, quiet: true }
			: answered;
		// The existing completion journal owns the visible card, not the consumption path.
		this.pi.appendEntry(ASK_COMPLETED_ENTRY, {
			...completion,
			display: true,
		});
		if (this.activeRequestId === request.requestId) {
			this.activeRequestId = undefined;
			this.panel = undefined;
		}
		this.surfaces.delete(request.requestId);
		request.completion = completion;
		this.onChange();
		request.draft = undefined;
		request.guiDraft = undefined;
		this.draftSignatures.delete(request.requestId);
		this.updateStatus();
		this.finishWait();
		this.deliverIdle();
	}

	/** Tell other extensions before the answer reaches the agent. Returns whether its owner asked for quiet delivery. */
	private emitAnswered(
		request: QueuedRequest,
		completion: QueuedAnswer
	): boolean {
		let quiet = false;
		try {
			this.pi.events.emit(PI_ASK_ANSWERED_EVENT, {
				version: 1,
				requestId: request.requestId,
				...(request.owner ? { owner: request.owner } : {}),
				...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
				...(completion.result ? { result: completion.result } : {}),
				...(completion.error ? { error: completion.error } : {}),
				deliverQuietly: () => {
					quiet = Boolean(request.owner);
				},
			} satisfies ExtensionAskAnsweredEvent);
		} catch (error) {
			this.context?.ui.notify(
				`Answer listener failed: ${String(error)}`,
				"error"
			);
		}
		return quiet;
	}

	private start(): void {
		if (this.stopWaitingForEditor) {
			return;
		}
		const signal = this.generation.signal;
		queueMicrotask(() => {
			if (signal.aborted) {
				return;
			}
			this.pump(signal).catch((error) => {
				if (!signal.aborted) {
					this.context?.ui.notify(
						`Question queue failed: ${String(error)}`,
						"error"
					);
				}
			});
		});
	}
}

/** Register branch recovery and boundary delivery for one extension runtime. */
export function createBackgroundAskRuntime(
	pi: ExtensionAPI,
	remoteAsk?: RemoteAskRuntime,
	onChange?: () => void
): BackgroundAskRuntime {
	const runtime = new BackgroundAskRuntime(pi, remoteAsk, onChange);
	pi.on("tool_execution_start", (event) => runtime.trackExecution(event));
	pi.on("tool_execution_end", (event) =>
		runtime.forgetExecution(event.toolCallId)
	);
	pi.on("session_shutdown", () => runtime.dispose());
	pi.on("input", (event) => {
		if (event.source === "interactive") {
			runtime.onUserInput();
		}
	});
	pi.registerCommand("ask-queue", {
		description: "Reopen pending questions without replacing normal input",
		handler: async (_args, ctx) => runtime.open(ctx),
	});
	pi.registerCommand("ask-defer", {
		description:
			"Defer all questions and release the current wait without cancelling requests",
		handler: async () => runtime.defer("hidden"),
	});
	pi.on("agent_settled", () => runtime.deliverIdle());
	pi.on("turn_start", (_event, ctx) => runtime.reconcileDelivery(ctx));
	pi.on("turn_end", (event, ctx) => runtime.deliverBoundary(event, ctx));
	pi.on("agent_before_settle", (event, ctx) =>
		runtime.deliverBoundary(event, ctx)
	);
	return runtime;
}

/** Cancelled and quiet answers are context for the next turn; others start or extend one. */
function wakesAgent(answer: QueuedAnswer): boolean {
	return !(answer.result?.cancelled || answer.quiet);
}

function waitInterrupted(): DOMException {
	return new DOMException("Question wait interrupted", "AbortError");
}

function answerMessage(answer: QueuedAnswer) {
	const images = answer.result ? imageContent(answer.result) : [];
	return {
		customType: ASK_ANSWER_MESSAGE,
		content: images.length
			? [{ type: "text" as const, text: formatQueuedAnswer(answer) }, ...images]
			: formatQueuedAnswer(answer),
		display: false,
		details: answer,
	};
}
