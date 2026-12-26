import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The window loads this file as it is, without types.
import { findOpenRequests } from "../circus/questions.js";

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
});
