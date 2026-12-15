import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { QueuedRequest } from "./background-ask-state.ts";
import type { RemoteAskRuntime } from "./remote-ask.ts";

export const OPEN_FORMS_EVENT = "agent:open-forms";
export const OPEN_FORMS_REQUEST_EVENT = "agent:open-forms:request";

export interface OpenForm {
	background: boolean;
	createdAt: string;
	flowId: string;
	questions: number;
	title: string;
}

function displayTitle(
	title: string | undefined,
	prompt: string | undefined
): string {
	const normalize = (value: string | undefined) =>
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip terminal control characters from metadata.
		(value ?? "").replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
	return Array.from(normalize(title) || normalize(prompt) || "Question")
		.slice(0, 120)
		.join("");
}

/** Project only metadata, never choices, context, drafts or answers. */
export function buildOpenForms(
	queued: readonly QueuedRequest[],
	foreground: ReturnType<RemoteAskRuntime["pendingFlows"]>
): OpenForm[] {
	const forms = new Map<string, OpenForm>();
	const queuedFlowIds = new Set(
		queued.map((request) => `tool:${request.toolCallId ?? request.requestId}`)
	);
	for (const request of queued) {
		if (request.completion) {
			continue;
		}
		const flowId = `tool:${request.toolCallId ?? request.requestId}`;
		forms.set(flowId, {
			flowId,
			title: displayTitle(
				request.params.title,
				request.params.questions[0]?.prompt
			),
			questions: request.params.questions.length,
			background: true,
			createdAt: new Date(
				typeof request.startedAt === "number" &&
					Number.isFinite(request.startedAt)
					? request.startedAt
					: Date.now()
			).toISOString(),
		});
	}
	for (const flow of foreground) {
		if (queuedFlowIds.has(flow.flowId)) {
			continue;
		}
		forms.set(flow.flowId, {
			flowId: flow.flowId,
			title: displayTitle(flow.title, flow.questions[0]?.prompt),
			questions: flow.questions.length,
			background: false,
			createdAt: new Date(flow.createdAt).toISOString(),
		});
	}
	return [...forms.values()].sort((a, b) => {
		const timeOrder = a.createdAt.localeCompare(b.createdAt);
		if (timeOrder || a.flowId === b.flowId) {
			return timeOrder;
		}
		return a.flowId < b.flowId ? -1 : 1;
	});
}

/** Coalesce synchronous mutations so presenter changes do not expose transient snapshots. */
export function createOpenFormsPublisher(
	events: ExtensionAPI["events"],
	getForms: () => OpenForm[]
) {
	let scheduled = false;
	let disposed = false;
	const publish = () =>
		events.emit(OPEN_FORMS_EVENT, { version: 1, forms: getForms() });
	const changed = () => {
		if (scheduled || disposed) {
			return;
		}
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			if (!disposed) {
				publish();
			}
		});
	};
	const unsubscribe = events.on(OPEN_FORMS_REQUEST_EVENT, (value) => {
		if (
			value &&
			typeof value === "object" &&
			"version" in value &&
			value.version === 1
		) {
			publish();
		}
	});
	return {
		changed,
		dispose: () => {
			disposed = true;
			unsubscribe();
		},
	};
}
