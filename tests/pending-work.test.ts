import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPendingWork, pendingWorkListener } from "../src/pending-work.ts";
import type { RemoteAskRuntime } from "../src/remote-ask.ts";

const question = {
	id: "q",
	label: "Q",
	prompt: "Prompt",
	type: "single" as const,
	options: [],
};
const flow = (flowId: string, toolCallId?: string) => ({
	flowId,
	toolCallId,
	createdAt: 123,
	questions: [question],
});
type Flows = ReturnType<RemoteAskRuntime["pendingFlows"]>;
const owned = {
	kind: "question",
	summary: "Owned",
	state: "awaiting answer (owner controls delivery)",
	wakes: null,
	startedAt: 42,
	flowId: "tool:owned",
};
const normal = {
	kind: "question",
	summary: "Normal",
	state: "awaiting answer",
	wakes: true,
	wakeOn: "an answer",
	startedAt: 43,
	flowId: "tool:normal",
};

test("pane handoff gets a synchronous snapshot with distinct identities and unchanged reports", () => {
	let background = [owned, normal];
	let foreground: Flows = [flow("tool:normal", "normal"), flow("foreground")];
	const listener = pendingWorkListener(() =>
		buildPendingWork(background, new Set(["owned", "normal"]), foreground)
	);
	const items: unknown[] = [];
	listener({
		version: 1,
		purpose: "pane-handoff",
		add: (item: unknown) => items.push(item),
	});
	assert.deepEqual(items, [
		owned,
		normal,
		{
			kind: "question",
			summary: "Prompt",
			state: "awaiting answer",
			wakes: true,
			wakeOn: "an answer",
			startedAt: 123,
			flowId: "foreground",
		},
	]);
	background = [normal];
	foreground = [flow("tool:normal", "normal")];
	const remaining: unknown[] = [];
	listener({
		version: 1,
		purpose: "pane-handoff",
		add: (item: unknown) => remaining.push(item),
	});
	assert.deepEqual(remaining, [normal]);
});

test("collisions and missing IDs keep reports without unsafe targets", () => {
	const first = { ...owned, flowId: "tool:shared" };
	const second = { ...normal, flowId: "tool:shared" };
	const items = buildPendingWork([first, second], new Set(["shared"]), [
		flow("tool:shared", "shared"),
		flow(""),
	]);
	assert.equal(items.length, 3);
	assert.deepEqual(
		items.map((item) => item.flowId),
		[undefined, undefined, undefined]
	);
	assert.deepEqual(
		items.map(({ flowId: _, ...item }) => item),
		[
			{
				kind: "question",
				summary: "Owned",
				state: "awaiting answer (owner controls delivery)",
				wakes: null,
				startedAt: 42,
			},
			{
				kind: "question",
				summary: "Normal",
				state: "awaiting answer",
				wakes: true,
				wakeOn: "an answer",
				startedAt: 43,
			},
			{
				kind: "question",
				summary: "Prompt",
				state: "awaiting answer",
				wakes: true,
				wakeOn: "an answer",
				startedAt: 123,
			},
		]
	);
	assert.equal(
		buildPendingWork([second], new Set(["shared"]), [
			flow("tool:shared", "shared"),
		])[0].flowId,
		"tool:shared"
	);
});
