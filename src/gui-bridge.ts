import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type ExternalAskConnection,
	type ExternalAskProvider,
	type ExternalAskRequest,
	PI_ASK_EXTERNAL_UI_EVENT,
} from "./external-ui.ts";
import { ImageStage } from "./gui-bridge-images.ts";
import type {
	GuiQueuedForm,
	GuiQueueListener,
	GuiQueuePresenter,
} from "./gui-queue.ts";
import {
	PI_ASK_COMPLETED_EVENT,
	PI_ASK_SUBMIT_EVENT,
	PI_ASK_SUBMIT_RESULT_EVENT,
	type RemoteAskCompletedEvent,
	type RemoteAskSubmitResultEvent,
} from "./remote-ask.ts";
import type { AskImage } from "./types.ts";

/**
 * Ask bridge v1 (LPT-2296 spike): the private channel between this extension and the GUI v2 broker
 * of Stereo View. The broker owns the listener and Pi dials out; the endpoint and a random token
 * travel in the environment and are deleted from `process.env` at load, so shells that the agent
 * starts never inherit them. Without the variables nothing here runs and the TUI is unchanged.
 */
export const ASK_BRIDGE_ENV = "PI_AGENT_ASK_BRIDGE";
export const ASK_BRIDGE_TOKEN_ENV = "PI_AGENT_ASK_BRIDGE_TOKEN";

export const ASK_BRIDGE_LIMITS = {
	/** A record to the hub, in UTF-16 code units, excluding LF. */
	record: 256 * 1024,
	/** A flow record is fitted into this many units, below the record limit. */
	flowRecord: 192 * 1024,
	/** A question context is sent inline up to this many units; the rest is read in pages. */
	inlineContext: 8 * 1024,
	/** The largest page of a context read. */
	contextPage: 32 * 1024,
	/** A draft (JSON text) is at most this many units. */
	draft: 96 * 1024, // the whole request line must fit the broker's 128 KiB request cap
	/** The socket queue; beyond it incremental records are dropped and a new snapshot follows. */
	queue: 1024 * 1024,
	/** Operation ids remembered per flow, and closed flows remembered. */
	opsPerFlow: 64,
	closedFlows: 32,
	/** Requests in flight. */
	requests: 16,
} as const;

type Json = Record<string, unknown>;

interface Flow {
	/** A queued background form: the queue's request id and the journal hook for its drafts. */
	background?: { onDraft(draft: unknown): void; requestId: string };
	/** Every context in full, by question id. */
	contexts: Map<string, string>;
	createdAt: number;
	draft?: unknown;
	flowId: string;
	lastOp?: string;
	ops: Map<string, Json>;
	/** Place at the surface: the form with the lowest number owns it (first in, first out). */
	order: number;
	questions: ExternalAskRequest["questions"];
	revision: number;
	title?: string;
	toolCallId: string;
}

interface Closed {
	at: number;
	opId?: string;
	outcome: "answered" | "cancelled";
}

interface Endpoint {
	bridgeId: string;
	path: string;
	token: string;
}

const SLOT = Symbol.for("pi-agent-ask.gui-bridge.endpoint");

/** Read the endpoint once and remove it from the environment; a reload reuses the saved one. */
export function readAskBridgeEndpoint(): Endpoint | undefined {
	const holder = globalThis as unknown as { [SLOT]?: Endpoint };
	if (!holder[SLOT]) {
		const path = process.env[ASK_BRIDGE_ENV];
		const token = process.env[ASK_BRIDGE_TOKEN_ENV];
		Reflect.deleteProperty(process.env, ASK_BRIDGE_ENV);
		Reflect.deleteProperty(process.env, ASK_BRIDGE_TOKEN_ENV);
		if (path && token) {
			holder[SLOT] = { path, token, bridgeId: randomBytes(6).toString("hex") };
		}
	}
	return holder[SLOT];
}

type EventBus = ExtensionAPI["events"];

export class AskGuiBridge implements GuiQueuePresenter {
	private readonly flows = new Map<string, Flow>();
	private readonly listeners = new Set<GuiQueueListener>();
	/** The background queue is put aside: its forms stay, but they do not take the surface. */
	private aside = false;
	private waitId?: string;
	private orderCount = 0;
	/** Answer images staged in chunks (ask bridge v1, "Images"). */
	private readonly images = new ImageStage();
	private readonly closed = new Map<string, Closed>();
	private socket: Socket | undefined;
	private ready = false;
	private disposed = false;
	private epochCount = 0;
	private epoch = "";
	private seq = 0;
	private inFlight = 0;
	private needsSnapshot = false;
	private retry: ReturnType<typeof setTimeout> | undefined;
	private delay = 250;
	private readonly unsubscribe: Array<() => void> = [];
	private readonly submitResults = new Map<
		string,
		RemoteAskSubmitResultEvent
	>();

	private readonly endpoint: Endpoint;
	private readonly events: EventBus;
	private readonly session: () => string | null;

	private readonly readClipboard: () => Promise<AskImage | null>;

	constructor(
		endpoint: Endpoint,
		events: EventBus,
		session: () => string | null,
		readClipboard: () => Promise<AskImage | null> = async () =>
			(await import("./clipboard-image.ts")).readClipboardImage()
	) {
		this.endpoint = endpoint;
		this.events = events;
		this.session = session;
		this.readClipboard = readClipboard;
		this.unsubscribe.push(
			events.on(PI_ASK_EXTERNAL_UI_EVENT, (data: unknown) =>
				this.negotiate(data as ExternalAskConnection)
			),
			events.on(PI_ASK_SUBMIT_RESULT_EVENT, (data: unknown) => {
				const result = data as RemoteAskSubmitResultEvent;
				this.submitResults.set(result.requestId, result);
			}),
			events.on(PI_ASK_COMPLETED_EVENT, (data: unknown) =>
				this.completed(data as RemoteAskCompletedEvent)
			)
		);
		this.dial();
	}

	get connected(): boolean {
		return this.ready;
	}

	/** Facts for tests and probes; never question or answer text. */
	probe(): { closed: number; connected: boolean; flows: number } {
		return {
			connected: this.ready,
			flows: this.flows.size,
			closed: this.closed.size,
		};
	}

	/** Drop the connection but keep the flows; the bridge dials again by itself. */
	dispose(): void {
		this.disposed = true;
		clearTimeout(this.retry);
		for (const off of this.unsubscribe.splice(0)) {
			off();
		}
		this.socket?.destroy();
	}

	// Negotiation ---------------------------------------------------------------------------

	private negotiate(connection: ExternalAskConnection): void {
		// Offered only while the authenticated channel is up: otherwise the agent gets the honest
		// noninteractive answer instead of a form nobody can see.
		if (!this.ready || this.disposed || connection.mode === "tui") {
			return;
		}
		connection.connect(this.provider());
	}

	private provider(): ExternalAskProvider {
		return {
			version: 1,
			id: "stereo-gui-v2",
			open: (request) => this.open(request),
		};
	}

	private open(request: ExternalAskRequest): Promise<unknown> {
		const flow: Flow = {
			flowId: request.flowId,
			toolCallId: request.toolCallId,
			title: request.title,
			createdAt: Date.now(),
			questions: request.questions,
			contexts: new Map(
				request.questions.flatMap((question) =>
					question.context === undefined
						? []
						: ([[question.id, question.context]] as const)
				)
			),
			revision: 1,
			ops: new Map(),
			order: ++this.orderCount,
		};
		this.flows.set(flow.flowId, flow);
		this.sendFlow(flow);
		// The answer comes through the shared submit path (events), never through this promise.
		return new Promise((resolve) => {
			request.signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
	}

	// Background queue (LPT-2300) -----------------------------------------------------------

	listen(listener: GuiQueueListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	present(form: GuiQueuedForm): void {
		if (this.flows.has(form.flowId)) {
			return;
		}
		const flow: Flow = {
			flowId: form.flowId,
			toolCallId: form.toolCallId,
			title: form.title,
			createdAt: Date.now(),
			questions: form.questions,
			contexts: new Map(
				form.questions.flatMap((question) =>
					question.context === undefined
						? []
						: ([[question.id, question.context]] as const)
				)
			),
			// A restored draft is the form's own; the first write of the view continues from this revision.
			revision: 1,
			...(form.draft === undefined ? {} : { draft: form.draft }),
			ops: new Map(),
			order: ++this.orderCount,
			background: { requestId: form.requestId, onDraft: form.onDraft },
		};
		this.flows.set(flow.flowId, flow);
		this.sendFlow(flow);
	}

	/** A connected broker can queue a real composer prompt during this wait. */
	setWait(waitId: string | undefined): void {
		if (this.waitId !== waitId) {
			this.waitId = waitId;
			this.snapshot();
		}
	}

	setAside(aside: boolean): void {
		if (this.aside === aside) {
			return;
		}
		this.aside = aside;
		if (!aside) {
			for (const flow of this.flows.values()) {
				if (flow.background) {
					flow.order = ++this.orderCount;
				}
			}
		}
		this.snapshot();
	}

	withdraw(flowIds: readonly string[]): void {
		let changed = false;
		for (const flowId of flowIds) {
			changed = this.flows.delete(flowId) || changed;
		}
		if (changed) {
			this.snapshot();
		}
	}

	private completed(event: RemoteAskCompletedEvent): void {
		const flow = this.flows.get(event.flowId);
		if (!flow) {
			return;
		}
		this.flows.delete(flow.flowId);
		this.images.clear(flow.flowId);
		const outcome = event.result.cancelled ? "cancelled" : "answered";
		this.closed.set(flow.flowId, {
			outcome,
			opId: flow.lastOp,
			at: Date.now(),
		});
		while (this.closed.size > ASK_BRIDGE_LIMITS.closedFlows) {
			const oldest = this.closed.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			this.closed.delete(oldest);
		}
		this.write(
			{
				type: "closed",
				epoch: this.epoch,
				seq: ++this.seq,
				flowId: flow.flowId,
				outcome,
				...(flow.lastOp ? { opId: flow.lastOp } : {}),
			},
			true
		);
	}

	// Wire ----------------------------------------------------------------------------------

	private dial(): void {
		if (this.disposed) {
			return;
		}
		const socket = connect(this.endpoint.path);
		this.socket = socket;
		socket.setEncoding("utf8");
		let pending = "";
		socket.on("connect", () => {
			this.delay = 250;
			socket.write(
				`${JSON.stringify({
					v: 1,
					type: "hello",
					token: this.endpoint.token,
					bridgeId: this.endpoint.bridgeId,
					pid: process.pid,
				})}\n`
			);
			this.ready = true;
			this.snapshot();
			// Forms that the queue holds (restored from the journal, or queued while the channel was down) are shown now.
			for (const listener of [...this.listeners]) {
				listener.onConnected();
			}
		});
		socket.on("data", (text: string) => {
			pending += text;
			for (
				let end = pending.indexOf("\n");
				end >= 0;
				end = pending.indexOf("\n")
			) {
				const line = pending.slice(0, end);
				pending = pending.slice(end + 1);
				this.receive(line);
			}
			if (pending.length > ASK_BRIDGE_LIMITS.record) {
				socket.destroy();
			}
		});
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			if (this.socket === socket) {
				this.ready = false;
				this.socket = undefined;
			}
			if (!this.disposed) {
				this.retry = setTimeout(() => this.dial(), this.delay);
				this.delay = Math.min(this.delay * 2, 5000);
			}
		});
		socket.on("drain", () => {
			if (this.needsSnapshot && this.ready) {
				this.snapshot();
			}
		});
	}

	/** A new epoch with every open flow: after connecting, and after a dropped update. */
	private snapshot(): void {
		this.needsSnapshot = false;
		this.epoch = `${this.endpoint.bridgeId}.${++this.epochCount}`;
		this.seq = 0;
		this.write(
			{
				type: "snapshot",
				epoch: this.epoch,
				seq: 0,
				session: this.session(),
				aside: this.aside,
				...(this.waitId ? { waitId: this.waitId } : {}),
				flows: [...this.flows.values()].map((flow) => this.wire(flow)),
			},
			false
		);
	}

	private sendFlow(flow: Flow): void {
		this.write(
			{
				type: "flow",
				epoch: this.epoch,
				seq: ++this.seq,
				flow: this.wire(flow),
			},
			true
		);
	}

	/** The flow as the view sees it: contexts clipped, draft only when it fits. */
	private wire(flow: Flow): Json {
		const staged = this.images.list(flow.flowId);
		const build = (inline: number, withDraft: boolean): Json => ({
			flowId: flow.flowId,
			toolCallId: flow.toolCallId,
			...(flow.title ? { title: flow.title } : {}),
			createdAt: flow.createdAt,
			revision: flow.revision,
			order: flow.order,
			...(flow.background
				? { background: true, requestId: flow.background.requestId }
				: {}),
			questions: flow.questions.map((question) => {
				const full = question.context;
				if (full === undefined || full.length <= inline) {
					return question;
				}
				return {
					...question,
					context: clip(full, inline),
					contextClipped: true,
					contextLength: full.length,
				};
			}),
			...(staged.length > 0 ? { images: staged } : {}),
			...(withDraft && flow.draft !== undefined ? { draft: flow.draft } : {}),
			...(!withDraft && flow.draft !== undefined ? { draftOmitted: true } : {}),
		});
		for (const [inline, withDraft] of [
			[ASK_BRIDGE_LIMITS.inlineContext, true],
			[ASK_BRIDGE_LIMITS.inlineContext, false],
			[512, false],
		] as const) {
			const wire = build(inline, withDraft);
			if (JSON.stringify(wire).length <= ASK_BRIDGE_LIMITS.flowRecord) {
				return wire;
			}
		}
		return build(0, false);
	}

	/** Incremental records may be dropped under pressure; a snapshot follows on drain. */
	private write(record: Json, droppable: boolean): void {
		const socket = this.socket;
		if (!(socket && this.ready) || socket.destroyed) {
			return;
		}
		if (
			droppable &&
			(this.needsSnapshot || socket.writableLength > ASK_BRIDGE_LIMITS.queue)
		) {
			this.needsSnapshot = true;
			return;
		}
		const line = JSON.stringify({ v: 1, ...record });
		if (line.length > ASK_BRIDGE_LIMITS.record) {
			// Cannot happen for a fitted record; a reply that is too large becomes an error.
			if (typeof record.requestId === "string") {
				socket.write(
					`${JSON.stringify({ v: 1, requestId: record.requestId, ok: false, error: { code: "too-large", message: "The reply is too large" } })}\n`
				);
			}
			return;
		}
		socket.write(`${line}\n`);
	}

	// Requests ------------------------------------------------------------------------------

	private receive(line: string): void {
		let request: Json;
		try {
			request = JSON.parse(line) as Json;
		} catch {
			this.socket?.destroy();
			return;
		}
		const requestId =
			typeof request.requestId === "string" ? request.requestId : "";
		if (request.v !== 1 || !requestId || typeof request.op !== "string") {
			return;
		}
		if (this.inFlight >= ASK_BRIDGE_LIMITS.requests) {
			this.reply(requestId, undefined, {
				code: "busy",
				message: "Too many requests",
			});
			return;
		}
		if (request.op === "image-paste") {
			this.paste(requestId, request);
			return;
		}
		this.inFlight++;
		try {
			const outcome = this.handle(request);
			this.reply(requestId, outcome.result, outcome.error);
		} catch {
			this.reply(requestId, undefined, {
				code: "failed",
				message: "The request failed",
			});
		} finally {
			this.inFlight--;
		}
	}

	/**
	 * `image-paste`: read the clipboard image on Pi's machine (as the TUI does) and stage it as `imageId`, a name the view made.
	 * The same `imageId` again is the lost reply: it names the staged image and never reads the clipboard twice.
	 */
	private paste(requestId: string, request: Json): void {
		const flowId = typeof request.flowId === "string" ? request.flowId : "";
		const imageId = typeof request.imageId === "string" ? request.imageId : "";
		const refuse = (error: Json) => this.reply(requestId, undefined, error);
		if (!this.flows.has(flowId)) {
			refuse(this.closedError(flowId, "").error as Json);
			return;
		}
		const known = this.images.list(flowId).find((item) => item.id === imageId);
		if (known) {
			this.reply(requestId, { image: known });
			return;
		}
		if (this.inFlight >= ASK_BRIDGE_LIMITS.requests) {
			refuse({ code: "busy", message: "Too many requests" });
			return;
		}
		this.inFlight++;
		this.readClipboard()
			.then((image) => {
				if (!image) {
					refuse({ code: "no-image", message: "The clipboard holds no image" });
					return;
				}
				const flow = this.flows.get(flowId);
				if (!flow) {
					refuse(this.closedError(flowId, "").error as Json);
					return;
				}
				const staged = this.images.add(flowId, { ...image, id: imageId });
				if ("error" in staged) {
					refuse(staged.error);
					return;
				}
				this.sendFlow(flow);
				this.reply(requestId, { image: staged.image });
			})
			.catch((error: unknown) =>
				refuse({
					code: "clipboard-failed",
					message: error instanceof Error ? error.message : "Clipboard failed",
				})
			)
			.finally(() => {
				this.inFlight--;
			});
	}

	private reply(requestId: string, result?: Json, error?: Json): void {
		this.write(
			error
				? { requestId, ok: false, error }
				: { requestId, ok: true, result: result ?? {} },
			false
		);
	}

	private handle(request: Json): { error?: Json; result?: Json } {
		const flowId = typeof request.flowId === "string" ? request.flowId : "";
		const opId = typeof request.opId === "string" ? request.opId : "";
		switch (request.op) {
			case "state":
				return this.state(flowId);
			case "context":
				return this.context(flowId, request);
			case "queue":
				return this.queue(request);
			case "draft":
				return this.draft(flowId, opId, request);
			case "image":
			case "image-read":
			case "image-drop":
				return this.image(flowId, request);
			case "submit":
			case "cancel":
				return this.submit(flowId, opId, request);
			default:
				return { error: { code: "bad-request", message: "Unknown operation" } };
		}
	}

	/** The authoritative answer to "what became of my request", used instead of any retry. */
	private state(flowId: string): { error?: Json; result?: Json } {
		const flow = this.flows.get(flowId);
		if (flow) {
			return {
				result: {
					status: "open",
					revision: flow.revision,
					...(flow.draft === undefined ? {} : { draft: flow.draft }),
				},
			};
		}
		const closed = this.closed.get(flowId);
		if (closed) {
			return {
				result: {
					status: "closed",
					outcome: closed.outcome,
					...(closed.opId ? { opId: closed.opId } : {}),
				},
			};
		}
		return { result: { status: "unknown" } };
	}

	/**
	 * Put the background queue aside or resume it. Both are idempotent state changes owned by the queue's runtime, so they carry
	 * no operation id and a lost reply is answered by the next snapshot (`aside`).
	 */
	private queue(request: Json): { error?: Json; result?: Json } {
		const action = request.action;
		if (action === "user-message" && typeof request.waitId === "string") {
			if (request.waitId === this.waitId) {
				for (const listener of [...this.listeners]) {
					listener.onUserMessage(request.waitId);
				}
			}
			return { result: { aside: this.aside } };
		}
		if ((action !== "aside" && action !== "resume") || !this.listeners.size) {
			return {
				error: { code: "bad-request", message: "Unknown queue action" },
			};
		}
		for (const listener of [...this.listeners]) {
			listener.onAside(action === "aside");
		}
		return { result: { aside: this.aside } };
	}

	private context(
		flowId: string,
		request: Json
	): { error?: Json; result?: Json } {
		const flow = this.flows.get(flowId);
		const questionId = String(request.questionId ?? "");
		const text = flow?.contexts.get(questionId);
		if (!flow || text === undefined) {
			return { error: { code: "not-found", message: "No such context" } };
		}
		const offset = Number(request.offset ?? 0);
		const limit = Math.min(
			Number.isFinite(Number(request.limit))
				? Number(request.limit)
				: ASK_BRIDGE_LIMITS.contextPage,
			ASK_BRIDGE_LIMITS.contextPage
		);
		if (!(Number.isInteger(offset) && offset >= 0 && limit >= 2)) {
			return { error: { code: "bad-request", message: "Bad range" } };
		}
		const start =
			offset > 0 && isLowSurrogate(text, offset) ? offset - 1 : offset;
		const end = Math.min(text.length, clipEnd(text, start + limit));
		return {
			result: {
				text: text.slice(start, end),
				from: start,
				to: end,
				total: text.length,
			},
		};
	}

	/** Staged answer images: one chunk in, one chunk out, or one dropped. Chunks are idempotent, so no operation id. */
	private image(
		flowId: string,
		request: Json
	): { error?: Json; result?: Json } {
		const flow = this.flows.get(flowId);
		if (!flow) {
			return this.closedError(flowId, "");
		}
		if (request.op === "image-read") {
			return this.images.read(flowId, request);
		}
		const outcome =
			request.op === "image-drop"
				? this.images.drop(flowId, request)
				: this.images.put(flowId, request);
		// A completed or dropped image changes the flow's staged list: the views learn it from the flow record.
		if ("changed" in outcome && outcome.changed) {
			this.sendFlow(flow);
		}
		return outcome as { error?: Json; result?: Json };
	}

	private draft(
		flowId: string,
		opId: string,
		request: Json
	): { error?: Json; result?: Json } {
		const flow = this.flows.get(flowId);
		if (!flow) {
			return this.closedError(flowId, opId);
		}
		const cached = flow.ops.get(opId);
		if (opId && cached) {
			return cached.error
				? { error: cached.error as Json }
				: { result: cached };
		}
		if (!opId) {
			return { error: { code: "bad-request", message: "opId is required" } };
		}
		if (request.baseRevision !== flow.revision) {
			return {
				error: {
					code: "conflict",
					message: "The draft changed",
					revision: flow.revision,
					...(flow.draft === undefined ? {} : { draft: flow.draft }),
				},
			};
		}
		const text = JSON.stringify(request.draft ?? null);
		if (text.length > ASK_BRIDGE_LIMITS.draft) {
			return {
				error: { code: "too-large", message: "The draft is too large" },
			};
		}
		flow.draft = request.draft;
		flow.revision++;
		const result = { revision: flow.revision };
		this.remember(flow, opId, result);
		this.sendFlow(flow);
		flow.background?.onDraft(flow.draft);
		return { result };
	}

	private submit(
		flowId: string,
		opId: string,
		request: Json
	): { error?: Json; result?: Json } {
		if (!opId) {
			return { error: { code: "bad-request", message: "opId is required" } };
		}
		const flow = this.flows.get(flowId);
		if (!flow) {
			return this.closedError(flowId, opId);
		}
		const cached = flow.ops.get(opId);
		if (cached) {
			return cached.error
				? { error: cached.error as Json }
				: { result: cached };
		}
		const built = this.responseOf(flowId, request);
		if ("error" in built) {
			return { error: built.error };
		}
		const { response } = built;
		flow.lastOp = opId;
		this.submitResults.delete(opId);
		// The shared validation and completion path of the extension; the result is synchronous.
		this.events.emit(PI_ASK_SUBMIT_EVENT, {
			version: 1,
			flowId,
			requestId: opId,
			response,
		});
		const result = this.submitResults.get(opId);
		this.submitResults.delete(opId);
		if (!result) {
			flow.lastOp = undefined;
			return {
				error: { code: "failed", message: "The ask runtime did not answer" },
			};
		}
		if (!result.ok) {
			flow.lastOp = undefined;
			const error = { code: result.error, message: result.message };
			this.remember(flow, opId, { error });
			return { error };
		}
		return {
			result: { outcome: request.op === "cancel" ? "cancelled" : "answered" },
		};
	}

	/** The response handed to the shared submit path. Staged images become their bytes; one that is not whole is refused. */
	private responseOf(
		flowId: string,
		request: Json
	): { error: Json } | { response: unknown } {
		if (request.op === "cancel") {
			return {
				response: {
					kind: "cancel",
					...(request.comment === undefined
						? {}
						: { comment: request.comment }),
				},
			};
		}
		return this.images.resolve(flowId, request.response);
	}

	private closedError(
		flowId: string,
		opId: string
	): { error?: Json; result?: Json } {
		const closed = this.closed.get(flowId);
		if (!closed) {
			return { error: { code: "not-found", message: "No such flow" } };
		}
		// The same operation again is the lost acknowledgment, not a second answer.
		if (opId && closed.opId === opId) {
			return { result: { outcome: closed.outcome, duplicate: true } };
		}
		return {
			error: {
				code: "closed",
				message: "The flow is already closed",
				outcome: closed.outcome,
			},
		};
	}

	private remember(flow: Flow, opId: string, result: Json): void {
		flow.ops.set(opId, result);
		while (flow.ops.size > ASK_BRIDGE_LIMITS.opsPerFlow) {
			const oldest = flow.ops.keys().next().value;
			if (oldest === undefined) {
				break;
			}
			flow.ops.delete(oldest);
		}
	}
}

function isLowSurrogate(text: string, index: number): boolean {
	const code = text.charCodeAt(index);
	return code >= 0xdc_00 && code <= 0xdf_ff;
}

/** The end index for a cut near `index` that does not split a surrogate pair. */
function clipEnd(text: string, index: number): number {
	if (index >= text.length) {
		return text.length;
	}
	const code = text.charCodeAt(index - 1);
	return code >= 0xd8_00 && code <= 0xdb_ff ? index - 1 : index;
}

function clip(text: string, length: number): string {
	return text.slice(0, clipEnd(text, length));
}

/** Start the bridge when the broker passed an endpoint; returns a stop function. */
export function startAskGuiBridge(
	pi: Pick<ExtensionAPI, "events" | "on">
): AskGuiBridge | undefined {
	const endpoint = readAskBridgeEndpoint();
	if (!endpoint) {
		return;
	}
	let session: string | null = null;
	pi.on("session_start", (_event, ctx) => {
		session = ctx.sessionManager.getSessionId?.() ?? null;
	});
	const bridge = new AskGuiBridge(endpoint, pi.events, () => session);
	pi.on("session_shutdown", () => bridge.dispose());
	return bridge;
}
