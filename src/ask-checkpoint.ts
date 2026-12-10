import type {
	ExtensionAPI,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	HistoryCompletionSchema,
	HistoryRequestSchema,
} from "./ask-history-schema.ts";
import {
	getDeliveredRequestIds,
	type QueuedRequest,
	restoreQueuedRequests,
} from "./background-ask-state.ts";

const CHECKPOINT = "pi-compact:checkpoint";
const OWNER = "pi-agent-ask";
const TYPES = [
	"ask:queued",
	"ask:queue-completed",
	"ask:queue-draft",
	"ask:queue-gui-draft",
	"ask:queue-ui",
	"ask:pending-dismissed",
	"ask:payload",
	"ask:history-request",
	"ask:history-completed",
];
const owned = new Set(TYPES);
const QueueUiSchema = Type.Object({ hidden: Type.Boolean() });
const EntrySchema = Type.Object({
	type: Type.Literal("custom"),
	id: Type.String(),
	parentId: Type.Union([Type.String(), Type.Null()]),
	timestamp: Type.String(),
	customType: Type.String(),
	data: Type.Optional(Type.Unknown()),
});
const CheckpointSchema = Type.Object({
	version: Type.Literal(1),
	owner: Type.Literal(OWNER),
	state: Type.Object({
		entries: Type.Array(EntrySchema),
		order: Type.Array(Type.String()),
		delivered: Type.Array(Type.String()),
	}),
});

/** Replace covered journal records with the latest branch-local checkpoint and replay its tail. */
export function expandAskCheckpoint(
	branch: readonly SessionEntry[]
): SessionEntry[] {
	let checkpointIndex = -1;
	let state:
		| { entries: SessionEntry[]; order: string[]; delivered: string[] }
		| undefined;
	for (let index = 0; index < branch.length; index++) {
		const entry = branch[index];
		if (
			entry.type === "custom" &&
			entry.customType === CHECKPOINT &&
			Value.Check(CheckpointSchema, entry.data) &&
			entry.data.state.entries.every((item) => owned.has(item.customType))
		) {
			checkpointIndex = index;
			state = entry.data.state as {
				entries: SessionEntry[];
				order: string[];
				delivered: string[];
			};
		}
	}
	if (!state) {
		return [...branch];
	}
	const prefix = branch
		.slice(0, checkpointIndex)
		.filter(
			(entry) => !(entry.type === "custom" && owned.has(entry.customType))
		);
	const positions = new Map(state.order.map((id, index) => [id, index]));
	const ordered = [...prefix, ...state.entries].sort(
		(a, b) =>
			(positions.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
			(positions.get(b.id) ?? Number.MAX_SAFE_INTEGER)
	);
	const evidence = state.delivered.map(
		(requestId, index) =>
			({
				type: "custom_message",
				id: `ask-checkpoint-delivery-${index}`,
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: "ask:background-answer",
				content: "",
				display: false,
				details: { requestId },
			}) as SessionEntry
	);
	return [...ordered, ...evidence, ...branch.slice(checkpointIndex + 1)];
}

function getDraftData(
	entry: SessionEntry
): { requestId: string; draft?: unknown } | undefined {
	if (
		entry.type !== "custom" ||
		!entry.data ||
		typeof entry.data !== "object" ||
		!("requestId" in entry.data) ||
		typeof entry.data.requestId !== "string"
	) {
		return;
	}
	return entry.data as { requestId: string; draft?: unknown };
}

function findLatestDrafts(
	replay: readonly SessionEntry[]
): Map<string, SessionEntry> {
	const requests = new Map(
		restoreQueuedRequests(replay).map((request) => [request.requestId, request])
	);
	const latest = new Map<string, SessionEntry>();
	for (const entry of replay) {
		const data = getDraftData(entry);
		if (entry.type !== "custom" || !data) {
			continue;
		}
		const request = requests.get(data.requestId);
		let restored: unknown;
		if (entry.customType === "ask:queue-draft") {
			restored = request?.draft;
		}
		if (entry.customType === "ask:queue-gui-draft") {
			restored = request?.guiDraft;
		}
		if (
			restored !== undefined &&
			JSON.stringify(data.draft) === JSON.stringify(restored)
		) {
			latest.set(`${entry.customType}:${data.requestId}`, entry);
		}
	}
	return latest;
}

type CustomEntry = Extract<SessionEntry, { type: "custom" }>;

function resolvedCall(entry: SessionEntry): string | undefined {
	if (entry.type === "message" && entry.message.role === "toolResult") {
		return entry.message.toolCallId;
	}
	if (
		entry.type !== "custom" ||
		!entry.data ||
		typeof entry.data !== "object"
	) {
		return;
	}
	const data = entry.data as { requestId?: unknown; toolCallId?: unknown };
	if (
		entry.customType === "ask:pending-dismissed" &&
		typeof data.toolCallId === "string"
	) {
		return data.toolCallId;
	}
	if (entry.customType === "ask:queued" && typeof data.requestId === "string") {
		return typeof data.toolCallId === "string"
			? data.toolCallId
			: data.requestId;
	}
	return;
}

function assistantCalls(entry: SessionEntry): string[] {
	if (
		entry.type !== "message" ||
		entry.message.role !== "assistant" ||
		entry.message.stopReason !== "toolUse"
	) {
		return [];
	}
	return entry.message.content.flatMap((part) =>
		part.type === "toolCall" && part.name === "ask_user" ? [part.id] : []
	);
}

function unresolvedCalls(replay: readonly SessionEntry[]): Set<string> {
	const resolved = new Set(replay.map(resolvedCall));
	return new Set(
		replay.flatMap(assistantCalls).filter((id) => !resolved.has(id))
	);
}

interface Selection {
	completedHistory: Set<string>;
	keptQueue: Set<string>;
	latestDrafts: Map<string, SessionEntry>;
	latestUi?: SessionEntry;
	requests: Map<string, QueuedRequest>;
	unresolved: ReadonlySet<string>;
}

function selectQueueEntry(
	entry: CustomEntry,
	request: QueuedRequest | undefined,
	state: Selection
): SessionEntry[] {
	if (
		!request ||
		state.keptQueue.has(request.requestId) ||
		!restoreQueuedRequests([entry]).length
	) {
		return [];
	}
	state.keptQueue.add(request.requestId);
	if (request.completion && request.delivered) {
		return [
			{
				...entry,
				customType: "ask:pending-dismissed",
				data: { toolCallId: request.toolCallId ?? request.requestId },
			},
		];
	}
	return [entry];
}

function keepEntry(
	entry: CustomEntry,
	requestId: string,
	request: QueuedRequest | undefined,
	state: Selection
): boolean {
	const data = entry.data as { sourceEntryId?: unknown } | undefined;
	switch (entry.customType) {
		case "ask:queue-completed":
			return Boolean(
				request?.completion &&
					!request.delivered &&
					JSON.stringify(entry.data) === JSON.stringify(request.completion)
			);
		case "ask:queue-draft":
		case "ask:queue-gui-draft":
			return (
				state.latestDrafts.get(`${entry.customType}:${requestId}`) === entry
			);
		case "ask:queue-ui":
			return entry === state.latestUi;
		case "ask:pending-dismissed":
			return true;
		case "ask:payload":
			return (
				typeof data?.sourceEntryId === "string" &&
				state.unresolved.has(data.sourceEntryId)
			);
		case "ask:history-request":
			return (
				Value.Check(HistoryRequestSchema, entry.data) &&
				!state.completedHistory.has(requestId) &&
				Boolean(
					(request && !request.completion) ||
						state.unresolved.has(entry.data.toolCallId)
				)
			);
		default:
			return false;
	}
}

function selectRecoveryEntries(
	replay: readonly SessionEntry[],
	unresolved: ReadonlySet<string>
): SessionEntry[] {
	const completedHistory = new Set<string>();
	let latestUi: SessionEntry | undefined;
	for (const entry of replay) {
		if (entry.type !== "custom") {
			continue;
		}
		if (
			entry.customType === "ask:history-completed" &&
			Value.Check(HistoryCompletionSchema, entry.data)
		) {
			completedHistory.add(entry.data.requestId);
		}
		if (
			entry.customType === "ask:queue-ui" &&
			Value.Check(QueueUiSchema, entry.data)
		) {
			latestUi = entry;
		}
	}
	const state: Selection = {
		completedHistory,
		keptQueue: new Set(),
		latestDrafts: findLatestDrafts(replay),
		latestUi,
		requests: new Map(
			restoreQueuedRequests(replay).map((request) => [
				request.requestId,
				request,
			])
		),
		unresolved,
	};
	return replay.flatMap((entry) => selectEntry(entry, state));
}

function selectEntry(entry: SessionEntry, state: Selection): SessionEntry[] {
	if (entry.type !== "custom" || !owned.has(entry.customType)) {
		return [];
	}
	const data = entry.data as { requestId?: unknown } | undefined;
	const requestId = typeof data?.requestId === "string" ? data.requestId : "";
	const request = state.requests.get(requestId);
	if (entry.customType === "ask:queued") {
		return selectQueueEntry(entry, request, state);
	}
	return keepEntry(entry, requestId, request, state) ? [entry] : [];
}

/** Commit a fully constructed checkpoint synchronously before pi-compact takes its snapshot. */
export function registerAskCheckpoint(pi: ExtensionAPI): void {
	pi.events.on("pi-compact:prepare-checkpoints", (value: unknown) => {
		if (!value || typeof value !== "object" || !("ctx" in value)) {
			return;
		}
		const ctx = value.ctx as
			| { sessionManager?: { getBranch?: () => SessionEntry[] } }
			| undefined;
		if (typeof ctx?.sessionManager?.getBranch !== "function") {
			return;
		}
		const branch = ctx.sessionManager.getBranch();
		const records = branch.filter(
			(entry) => entry.type === "custom" && owned.has(entry.customType)
		);
		const replay = expandAskCheckpoint(branch);
		const unresolved = unresolvedCalls(replay);
		const entries = selectRecoveryEntries(replay, unresolved);
		const retainedIds = new Set(entries.map((entry) => entry.id));
		const order = replay
			.filter(
				(entry) =>
					retainedIds.has(entry.id) ||
					(entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.content.some(
							(part) => part.type === "toolCall" && unresolved.has(part.id)
						))
			)
			.map((entry) => entry.id);
		const state = {
			entries,
			order,
			delivered: [...getDeliveredRequestIds(replay)],
		};
		JSON.stringify(state);
		pi.appendEntry(CHECKPOINT, {
			version: 1,
			owner: OWNER,
			types: TYPES,
			covers: records.map((entry) => entry.id),
			state,
		});
	});
}
