import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The window loads this file as it is, without types.
import { buildResponse, findOpenRequests } from "../circus/questions.js";

const request = {
	requestId: "r1",
	background: false,
	questions: [{ id: "color" }, { id: "size" }, { id: "name" }],
};

test("the window shows only the requests without an outcome", () => {
	const beside = { ...request, requestId: "r2", background: true };
	const stopping = { ...request, requestId: "r3" };
	assert.deepEqual(
		findOpenRequests([request, beside, stopping], [{ requestId: "r1" }]),
		[stopping, beside]
	);
	// The same entry can come from the history and live.
	assert.deepEqual(findOpenRequests([request, request], []), [request]);
});

test("a text is a note next to a choice and the answer without one", () => {
	assert.deepEqual(
		buildResponse(request, [
			{ values: ["red"], text: "but dark" },
			{ values: [], text: "about 3 m" },
			{ values: [], text: " " },
		]),
		{
			kind: "answer",
			answers: {
				color: { values: ["red"], note: "but dark" },
				size: { customText: "about 3 m" },
			},
			skipped: ["name"],
		}
	);
});
