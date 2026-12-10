import type {
	ExtensionAPI,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HistoryCompletionSchema } from "./ask-history-schema.ts";
import {
	getDeliveredRequestIds,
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

function selectRecoveryEntries(
	replay: readonly SessionEntry[]
): SessionEntry[] {
	const latest = findLatestDrafts(replay);
	const completed = new Set<string>();
	for (const entry of replay) {
		if (
			entry.type === "custom" &&
			entry.customType === "ask:history-completed" &&
			Value.Check(HistoryCompletionSchema, entry.data)
		) {
			completed.add(entry.data.requestId);
		}
	}
	return replay.filter((entry) => {
		if (entry.type !== "custom" || !owned.has(entry.customType)) {
			return false;
		}
		const data = entry.data as { requestId?: unknown } | undefined;
		const requestId = typeof data?.requestId === "string" ? data.requestId : "";
		if (
			entry.customType === "ask:queue-draft" ||
			entry.customType === "ask:queue-gui-draft"
		) {
			return latest.get(`${entry.customType}:${requestId}`) === entry;
		}
		if (entry.customType === "ask:history-completed") {
			return false;
		}
		return (
			entry.customType !== "ask:history-request" || !completed.has(requestId)
		);
	});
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
		const entries = selectRecoveryEntries(replay);
		const state = {
			entries,
			order: replay.map((entry) => entry.id),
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
