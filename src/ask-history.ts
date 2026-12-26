import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
	ExtensionAPI,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	type HistoryCompletion,
	HistoryCompletionSchema,
	type HistoryKey,
	type HistoryRecord,
	type HistoryRequest,
	HistoryRequestSchema,
} from "./ask-history-schema.ts";
import type { QueuedAnswer } from "./background-ask-state.ts";
import type { AskResultAnswer, AskState } from "./types.ts";

const REQUEST_ENTRY = "ask:history-request";
const COMPLETION_ENTRY = "ask:history-completed";
type HistoryWriter = Pick<ExtensionAPI, "appendEntry">;

/** Save the normalized, loaded form before opening UI. Each invocation gets a new key. */
export function appendAskHistoryRequest(
	pi: HistoryWriter,
	toolCallId: string,
	state: AskState,
	background: boolean
): string {
	const requestId = randomUUID();
	const questions = state.questions.map(({ requestedType, ...question }) => ({
		...question,
		type: requestedType ?? question.type,
	}));
	pi.appendEntry(
		REQUEST_ENTRY,
		structuredClone({
			version: 1,
			requestId,
			toolCallId,
			title: state.title,
			background,
			createdAt: new Date().toISOString(),
			questions,
		} satisfies HistoryRequest)
	);
	return requestId;
}

/** Save an outcome before delivering it to the agent, including nested tool calls. */
export function appendAskHistoryCompletion(
	pi: HistoryWriter,
	completion: QueuedAnswer
): void {
	pi.appendEntry(
		COMPLETION_ENTRY,
		structuredClone({ version: 1, ...completion } satisfies HistoryCompletion)
	);
}

const ArchivedEntrySchema = Type.Object({
	id: Type.String(),
	parentId: Type.Union([Type.String(), Type.Null()]),
	type: Type.String(),
});

type HistorySession = Pick<
	import("@earendil-works/pi-coding-agent").SessionManager,
	"getSessionFile" | "getEntries" | "getBranch" | "getLeafId"
>;

/** Recover the active ancestry removed by pi-compact without including sibling branches. */
export async function readSessionAskHistory(
	manager: HistorySession
): Promise<HistoryRecord[]> {
	const sessionFile = manager.getSessionFile();
	if (!sessionFile?.endsWith(".jsonl")) {
		return readAskHistory(manager.getBranch());
	}
	const archivePath = `${sessionFile.slice(0, -".jsonl".length)}.archive.jsonl`;
	let archive: string;
	try {
		archive = await readFile(archivePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return readAskHistory(manager.getBranch());
		}
		throw error;
	}
	const branch = restoreArchivedBranch(archive, archivePath, manager);

	return readAskHistory(branch.reverse());
}

function restoreArchivedBranch(
	archive: string,
	archivePath: string,
	manager: HistorySession
): SessionEntry[] {
	const entries = new Map(
		manager.getEntries().map((entry) => [entry.id, entry])
	);
	const archived = new Set<string>();
	for (const line of archive.split("\n")) {
		if (!line.trim()) {
			continue;
		}
		const entry: unknown = JSON.parse(line);
		if (!Value.Check(ArchivedEntrySchema, entry)) {
			throw new Error(`Invalid session archive entry in ${archivePath}`);
		}
		// The earliest version precedes all later rewrites of this same entry.
		if (!archived.has(entry.id)) {
			entries.set(entry.id, entry as SessionEntry);
			archived.add(entry.id);
		}
	}
	const branch: SessionEntry[] = [];
	const visited = new Set<string>();
	let id = manager.getLeafId();
	while (id !== null) {
		if (visited.has(id)) {
			throw new Error(`Cycle in session history at ${id}`);
		}
		visited.add(id);
		const entry = entries.get(id);
		if (!entry) {
			throw new Error(`Missing session history entry ${id}`);
		}
		branch.push(entry);
		id = entry.parentId;
	}
	return branch;
}

/** Rebuild from the selected branch only, never from a summary or other file entries. */
export function readAskHistory(
	branch: readonly SessionEntry[]
): HistoryRecord[] {
	const requests = new Map<string, HistoryRequest>();
	const completions = new Map<string, HistoryCompletion>();
	for (const entry of branch) {
		if (entry.type !== "custom") {
			continue;
		}
		if (
			entry.customType === REQUEST_ENTRY &&
			Value.Check(HistoryRequestSchema, entry.data)
		) {
			requests.set(entry.data.requestId, entry.data);
		}
		if (
			entry.customType === COMPLETION_ENTRY &&
			Value.Check(HistoryCompletionSchema, entry.data)
		) {
			completions.set(entry.data.requestId, entry.data);
		}
	}
	return [...requests.values()].flatMap((request) =>
		request.questions.map((question) =>
			historyRecord(request, question, completions.get(request.requestId))
		)
	);
}

function historyRecord(
	request: HistoryRequest,
	question: HistoryRequest["questions"][number],
	completion?: HistoryCompletion
): HistoryRecord {
	const result = completion?.result;
	const answer =
		result && Object.hasOwn(result.answers, question.id)
			? result.answers[question.id]
			: undefined;
	const finalQuestion = result?.questions.find(
		(item) => item.id === question.id
	);
	return {
		requestId: request.requestId,
		questionId: question.id,
		title: request.title,
		createdAt: request.createdAt,
		background: request.background,
		question: {
			...question,
			...(finalQuestion
				? {
						type: finalQuestion.type,
						presentedType: finalQuestion.presentedType,
					}
				: {}),
		},
		status: outcomeStatus(completion, answer),
		answer,
		error: completion?.error,
	};
}

function outcomeStatus(
	completion: HistoryCompletion | undefined,
	answer?: AskResultAnswer
): HistoryRecord["status"] {
	if (completion?.error) {
		return "error";
	}
	const result = completion?.result;
	if (!result) {
		return "waiting";
	}
	if (result.cancelled) {
		return "cancelled";
	}
	return hasCommittedAnswer(answer) ? "answered" : "skipped";
}

/** Notes alone are not a committed answer. */
export function hasCommittedAnswer(answer?: AskResultAnswer): boolean {
	return Boolean(
		answer &&
			(answer.values.length > 0 ||
				answer.customText?.trim() ||
				answer.customImages?.length)
	);
}

/** Resolve the whole explicit selection before writing. No missing key is silently skipped. */
export function selectAskHistory(
	records: readonly HistoryRecord[],
	keys?: readonly HistoryKey[]
): HistoryRecord[] {
	if (!keys) {
		return [...records];
	}
	if (!keys.length) {
		throw new Error(
			"Select at least one question or omit keys to export all history."
		);
	}
	const selected = new Set<HistoryRecord>();
	for (const key of keys) {
		const record = records.find(
			(item) =>
				item.requestId === key.requestId && item.questionId === key.questionId
		);
		if (!record) {
			throw new Error(
				`Question not found on the current branch: ${key.requestId} / ${key.questionId}`
			);
		}
		selected.add(record);
	}
	return records.filter((record) => selected.has(record));
}

/** The request with this identity, unless the entries have its outcome. */
export function findOpenHistoryRequest(
	entries: readonly SessionEntry[],
	requestId: string
): HistoryRequest | undefined {
	let request: HistoryRequest | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom") {
			continue;
		}
		if (
			entry.customType === COMPLETION_ENTRY &&
			Value.Check(HistoryCompletionSchema, entry.data) &&
			entry.data.requestId === requestId
		) {
			return;
		}
		if (
			entry.customType === REQUEST_ENTRY &&
			Value.Check(HistoryRequestSchema, entry.data) &&
			entry.data.requestId === requestId
		) {
			request = entry.data;
		}
	}
	return request;
}

/** Recover the original journal identity when an interrupted tool request is reopened. */
export function findPendingHistoryRequest(
	branch: readonly SessionEntry[],
	toolCallId: string
): string | undefined {
	const completed = new Set<string>();
	for (const entry of [...branch].reverse()) {
		if (entry.type !== "custom") {
			continue;
		}
		if (
			entry.customType === COMPLETION_ENTRY &&
			Value.Check(HistoryCompletionSchema, entry.data)
		) {
			completed.add(entry.data.requestId);
		}
		if (
			entry.customType === REQUEST_ENTRY &&
			Value.Check(HistoryRequestSchema, entry.data) &&
			entry.data.toolCallId === toolCallId &&
			!completed.has(entry.data.requestId)
		) {
			return entry.data.requestId;
		}
	}
	return;
}
