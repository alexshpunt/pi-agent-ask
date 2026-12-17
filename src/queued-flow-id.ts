import type { QueuedRequest } from "./background-ask-state.ts";

/** The identity shared by a queued form and its remote presenter. */
export function queuedFlowId(
	request: Pick<QueuedRequest, "toolCallId" | "requestId">
): string {
	return `tool:${request.toolCallId ?? request.requestId}`;
}
