import assert from "node:assert/strict";
import test from "node:test";
import { type Json, open, setup } from "./fixtures/gui-bridge-hub.ts";

/**
 * The contract between this extension and the GUI v2 form of Stereo View (LPT-2297, walking skeleton S). The form reads the
 * flow record, writes a versioned draft and answers with `submit` or `cancel`; these tests pin exactly that, on the case the
 * accepted mockup uses ("Blocking": "Confirm the print run"), over the real bridge and a real external ask flow.
 */
const PRINT = {
	title: "Confirm the print run",
	questions: [
		{
			id: "print",
			label: "Print",
			prompt: "How many labels should I print?",
			type: "single",
			context:
				"There are 12 trays on the east bench. Printing can’t start until you choose a quantity.",
			options: [
				{
					value: "12",
					label: "12 labels",
					recommended: true,
					description: "one per tray",
				},
				{ value: "24", label: "24 labels" },
				{ value: "0", label: "Do not print" },
			],
		},
	],
};

/** The form's draft: a version, the step the reader is on and the chosen values per question. */
const draft = (step: number, values: string[]) => ({
	v: 1,
	step,
	answers: { print: { values } },
});

test("the flow record carries everything the form draws, in the shape the form reads", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flow } = ctx.hub.last("flow") as Json;
	assert.equal(typeof flow.flowId, "string");
	assert.equal(flow.title, "Confirm the print run");
	assert.equal(flow.revision, 1);
	assert.equal(flow.draft, undefined);
	assert.equal(flow.questions.length, 1);
	const [question] = flow.questions;
	assert.equal(question.id, "print");
	assert.equal(question.label, "Print");
	assert.equal(question.prompt, "How many labels should I print?");
	assert.equal(question.type, "single");
	assert.equal(question.context, PRINT.questions[0].context);
	assert.deepEqual(question.options, PRINT.questions[0].options);
	await ctx.hub.request("cancel", { flowId: flow.flowId, opId: "end" });
	await pending;
	await ctx.stop();
});

test("a question without a label gets its default name, so the form always has a trail to show", async () => {
	const ctx = await setup();
	const { label: _label, ...unnamed } = PRINT.questions[0];
	const pending = open(ctx, "unnamed", { questions: [unnamed] });
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flow } = ctx.hub.last("flow") as Json;
	assert.equal(flow.questions[0].label, "Q1");
	await ctx.hub.request("cancel", { flowId: flow.flowId, opId: "end" });
	await pending;
	await ctx.stop();
});

test("the form's draft is accepted as it is, bumps the revision once per change and survives a reconnect", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const first = await ctx.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: draft(0, ["24"]),
	});
	assert.deepEqual(first.result, { revision: 2 });
	const second = await ctx.hub.request("draft", {
		flowId,
		opId: "d2",
		baseRevision: 2,
		draft: draft(0, ["12"]),
	});
	assert.deepEqual(second.result, { revision: 3 });
	assert.deepEqual((ctx.hub.last("flow") as Json).flow.draft, draft(0, ["12"]));
	// A write the form repeats after a lost reply (same operation id) does not change the revision again.
	const repeated = await ctx.hub.request("draft", {
		flowId,
		opId: "d2",
		baseRevision: 2,
		draft: draft(0, ["12"]),
	});
	assert.deepEqual(repeated.result, { revision: 3 });
	// The extension owns the draft: a new epoch announces it again, so a restarted App finds the form as the reader left it.
	const hellos = ctx.hub.hellos;
	ctx.hub.socket?.destroy();
	await ctx.hub.until(
		() =>
			ctx.hub.hellos === hellos + 1 &&
			(ctx.hub.last("snapshot") as Json).epoch === "bridge.2",
		"the reconnect"
	);
	const [flow] = (ctx.hub.last("snapshot") as Json).flows;
	assert.equal(flow.revision, 3);
	assert.deepEqual(flow.draft, draft(0, ["12"]));
	await ctx.hub.request("cancel", { flowId, opId: "end" });
	await pending;
	await ctx.stop();
});

test("a conflicting draft answers with the authoritative revision and draft, which the form writes over", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	await ctx.hub.request("draft", {
		flowId,
		opId: "other",
		baseRevision: 1,
		draft: draft(0, ["0"]),
	});
	const stale = await ctx.hub.request("draft", {
		flowId,
		opId: "mine",
		baseRevision: 1,
		draft: draft(0, ["24"]),
	});
	assert.equal(stale.ok, false);
	assert.equal(stale.error.code, "conflict");
	assert.equal(stale.error.revision, 2);
	assert.deepEqual(stale.error.draft, draft(0, ["0"]));
	const again = await ctx.hub.request("draft", {
		flowId,
		opId: "mine-2",
		baseRevision: stale.error.revision,
		draft: draft(0, ["24"]),
	});
	assert.deepEqual(again.result, { revision: 3 });
	await ctx.hub.request("cancel", { flowId, opId: "end" });
	await pending;
	await ctx.stop();
});

test("Submit answers gives the agent the real tool result, once, and the closing record names the operation", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	await ctx.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: draft(1, ["12"]),
	});
	const reply = await ctx.hub.request("submit", {
		flowId,
		opId: "s1",
		response: { kind: "answer", answers: { print: { values: ["12"] } } },
	});
	assert.equal(reply.ok, true);
	assert.equal(reply.result.outcome, "answered");
	const result = await pending;
	assert.equal(result.cancelled, false);
	assert.deepEqual(result.answers.print.values, ["12"]);
	assert.deepEqual(
		result.questions.map((question) => question.id),
		["print"]
	);
	const closed = ctx.hub.last("closed") as Json;
	assert.deepEqual(
		{ flowId: closed.flowId, outcome: closed.outcome, opId: closed.opId },
		{ flowId, outcome: "answered", opId: "s1" }
	);
	// The reply to a repeated submit is a duplicate acknowledgment: the agent is never answered twice.
	const repeated = await ctx.hub.request("submit", {
		flowId,
		opId: "s1",
		response: { kind: "answer", answers: { print: { values: ["24"] } } },
	});
	assert.equal(repeated.result.duplicate, true);
	assert.equal(repeated.result.outcome, "answered");
	assert.equal(
		ctx.hub.records.filter((record) => record.type === "closed").length,
		1
	);
	await ctx.stop();
});

test("an answer with a value that is not an option is refused and the form stays open", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const refused = await ctx.hub.request("submit", {
		flowId,
		opId: "bad",
		response: { kind: "answer", answers: { print: { values: ["1000"] } } },
	});
	assert.equal(refused.ok, false);
	assert.equal(refused.error.code, "invalid_answer");
	assert.equal(typeof refused.error.message, "string");
	assert.equal(
		(await ctx.hub.request("state", { flowId })).result.status,
		"open"
	);
	await ctx.hub.request("cancel", { flowId, opId: "end" });
	await pending;
	await ctx.stop();
});

test("Cancel form closes the flow as cancelled, once, and the agent gets a cancelled result", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const reply = await ctx.hub.request("cancel", { flowId, opId: "c1" });
	assert.equal(reply.ok, true);
	assert.equal(reply.result.outcome, "cancelled");
	const result = await pending;
	assert.equal(result.cancelled, true);
	const closed = ctx.hub.last("closed") as Json;
	assert.equal(closed.outcome, "cancelled");
	assert.equal(closed.opId, "c1");
	const state = await ctx.hub.request("state", { flowId });
	assert.deepEqual(state.result, {
		status: "closed",
		outcome: "cancelled",
		opId: "c1",
	});
	await ctx.stop();
});

test("while the extension is disconnected the form's requests have nowhere to go, and the flow returns in the next epoch", async () => {
	const ctx = await setup();
	const pending = open(ctx, "print", PRINT);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	ctx.hub.socket?.destroy();
	await ctx.hub.until(() => !ctx.bridge.connected, "the loss");
	// The agent's call is still blocked: nothing answered it.
	const settled = await Promise.race([
		pending.then(() => "settled"),
		new Promise((resolve) => setTimeout(() => resolve("blocked"), 150)),
	]);
	assert.equal(settled, "blocked");
	await ctx.hub.until(() => ctx.bridge.connected, "the reconnect");
	await ctx.hub.until(
		() => (ctx.hub.last("snapshot") as Json).epoch === "bridge.2",
		"the new epoch"
	);
	assert.equal((ctx.hub.last("snapshot") as Json).flows[0].flowId, flowId);
	await ctx.hub.request("cancel", { flowId, opId: "end" });
	await pending;
	await ctx.stop();
});
