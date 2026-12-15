import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { QueuedRequest } from "../src/background-ask-state.ts";
import { buildOpenForms, createOpenFormsPublisher } from "../src/open-forms.ts";
import type { RemoteAskRuntime } from "../src/remote-ask.ts";

const question = {
	id: "q",
	label: "Question",
	prompt: "First prompt",
	type: "single" as const,
	options: [{ label: "secret", value: "secret" }],
};
const queue = (overrides: Partial<QueuedRequest> = {}): QueuedRequest => ({
	requestId: "q1",
	startedAt: 1000,
	params: { title: "  Hello\n world ", questions: [question] },
	presentSingleAsMulti: false,
	delivered: false,
	...overrides,
});

test("projects sorted metadata, deduplicates surfaces and hides sensitive data", () => {
	const foreground: ReturnType<RemoteAskRuntime["pendingFlows"]> = [
		{ flowId: "tool:q1", createdAt: 2000, questions: [question] },
		{ flowId: "flow:2", createdAt: 1000, questions: [question], title: "  " },
	];
	const result = buildOpenForms([queue()], foreground);
	assert.deepEqual(result, [
		{
			flowId: "flow:2",
			title: "First prompt",
			questions: 1,
			background: false,
			createdAt: "1970-01-01T00:00:01.000Z",
		},
		{
			flowId: "tool:q1",
			title: "Hello world",
			questions: 1,
			background: true,
			createdAt: "1970-01-01T00:00:01.000Z",
		},
	]);
	assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("does not resurrect a completed background form while its surface closes", () => {
	const foreground: ReturnType<RemoteAskRuntime["pendingFlows"]> = [
		{ flowId: "tool:q1", createdAt: 2000, questions: [question] },
	];
	assert.deepEqual(
		buildOpenForms([queue({ completion: { requestId: "q1" } })], foreground),
		[]
	);
});

test("colliding queued flow IDs produce one row until all matching forms close", () => {
	const first = queue({ requestId: "first", toolCallId: "owner" });
	const second = queue({ requestId: "second", toolCallId: "owner" });
	const surface: ReturnType<RemoteAskRuntime["pendingFlows"]> = [
		{ flowId: "tool:owner", createdAt: 2000, questions: [question] },
	];
	assert.equal(buildOpenForms([first, second], surface).length, 1);
	first.completion = { requestId: "first" };
	assert.equal(buildOpenForms([first, second], surface).length, 1);
	second.completion = { requestId: "second" };
	assert.deepEqual(buildOpenForms([first, second], surface), []);
});

test("normalizes and bounds titles with a fallback", () => {
	const forms = buildOpenForms(
		[
			queue({
				params: {
					title: " \u0000 ",
					questions: [{ ...question, prompt: "\n" }],
				},
			}),
			queue({
				requestId: "q2",
				params: { title: "😀".repeat(130), questions: [question] },
			}),
		],
		[]
	);
	assert.equal(forms[0]?.title, "Question");
	assert.equal(forms[1]?.title, "😀".repeat(120));
});

test("publishes a full snapshot on request and coalesces mutations", async () => {
	const listeners = new Map<string, (value: unknown) => void>();
	const emitted: unknown[] = [];
	const events = {
		on: (name: string, callback: (value: unknown) => void) => {
			listeners.set(name, callback);
			return () => listeners.delete(name);
		},
		emit: (_name: string, value: unknown) => {
			emitted.push(value);
		},
	} as unknown as ExtensionAPI["events"];
	let forms = buildOpenForms([queue()], []);
	const publisher = createOpenFormsPublisher(events, () => forms);
	publisher.changed();
	publisher.changed();
	forms = [];
	await Promise.resolve();
	assert.deepEqual(emitted, [{ version: 1, forms: [] }]);
	listeners.get("agent:open-forms:request")?.({ version: 2 });
	listeners.get("agent:open-forms:request")?.({ version: 1 });
	assert.deepEqual(emitted, [
		{ version: 1, forms: [] },
		{ version: 1, forms: [] },
	]);
	publisher.changed();
	publisher.dispose();
	await Promise.resolve();
	assert.equal(emitted.length, 2);
});
