import type { BackgroundAskRuntime } from "./background-ask.ts";
import type { RemoteAskRuntime } from "./remote-ask.ts";

type PendingItem = ReturnType<BackgroundAskRuntime["pendingWork"]>[number];

/** Respond synchronously, ignoring optional request metadata from the consumer. */
export function pendingWorkListener(getItems: () => PendingItem[]) {
	return (value: unknown) => {
		if (!value || typeof value !== "object") {
			return;
		}
		const request = value as { version?: unknown; add?: unknown };
		if (request.version !== 1 || typeof request.add !== "function") {
			return;
		}
		const add = request.add as (item: PendingItem) => void;
		for (const item of getItems()) {
			add(item);
		}
	};
}

/** Combine the synchronous reports without assigning an ambiguous form target. */
export function buildPendingWork(
	background: ReturnType<BackgroundAskRuntime["pendingWork"]>,
	queued: ReadonlySet<string>,
	flows: ReturnType<RemoteAskRuntime["pendingFlows"]>
): PendingItem[] {
	const foreground = flows
		.filter((flow) => !(flow.toolCallId && queued.has(flow.toolCallId)))
		.map((flow) => ({
			kind: "question",
			summary: flow.questions.map((question) => question.prompt).join("; "),
			state: "awaiting answer",
			wakes: true,
			wakeOn: "an answer",
			startedAt: flow.createdAt,
			...(flow.flowId ? { flowId: flow.flowId } : {}),
		}));
	const items: PendingItem[] = [...background, ...foreground];
	const counts = new Map<string, number>();
	for (const item of items) {
		if (item.flowId) {
			counts.set(item.flowId, (counts.get(item.flowId) ?? 0) + 1);
		}
	}
	return items.map((item) => {
		if (!item.flowId || counts.get(item.flowId) === 1) {
			return item;
		}
		const { flowId: _flowId, ...withoutFlowId } = item;
		return withoutFlowId;
	});
}
