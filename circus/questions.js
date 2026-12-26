/** Entry types that src/ask-history.ts stores in the session. */
export const REQUEST = "ask:history-request";
export const COMPLETION = "ask:history-completed";

/** Returns the requests without an outcome. Those that stop the agent go first, then the oldest. */
export function findOpenRequests(requests, completions) {
	const completed = new Set(completions.map(({ requestId }) => requestId));
	const open = new Map();
	for (const request of requests) {
		if (!completed.has(request.requestId)) {
			open.set(request.requestId, request);
		}
	}
	return [...open.values()].sort(
		(one, other) => Number(one.background) - Number(other.background)
	);
}

/** Whether the user answered with these choices and this text. */
export const isAnswered = ({ values, text }) =>
	values.length > 0 || text.trim() !== "";

/**
 * Builds the response for src/circus-forms.ts. filled: { values, text } of each question, in the order of the request.
 * A text next to a choice is a note, a text alone is the answer.
 */
export function buildResponse({ questions }, filled) {
	const answers = {};
	const skipped = [];
	for (const [index, { id }] of questions.entries()) {
		const { values, text } = filled[index];
		if (values.length > 0) {
			answers[id] = text.trim() ? { values, note: text } : { values };
		} else if (text.trim()) {
			answers[id] = { customText: text };
		} else {
			skipped.push(id);
		}
	}
	return { kind: "answer", answers, skipped };
}
