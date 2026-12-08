import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	appendAskHistoryCompletion,
	appendAskHistoryRequest,
	readAskHistory,
} from "../src/ask-history.ts";
import { applyRemoteAskResponse } from "../src/remote-ask.ts";
import { createInitialState } from "../src/state/create.ts";
import { summarizeResult } from "../src/state/result.ts";
import { type Json, open, setup } from "./fixtures/gui-bridge-hub.ts";

/**
 * What the GUI v2 form (LPT-2298, slice Q) can send through `submit` and `cancel`, checked against the real extension:
 * the real bridge, the real external ask flow, the real result (`toAskResult`), its model-facing summary and the history
 * journal at the original call. Everything here is synthetic.
 */
const PARAMS = {
	title: "Greenhouse plan",
	questions: [
		{
			id: "color",
			label: "Color",
			prompt: "Which color?",
			type: "single",
			options: [
				{ value: "blue", label: "Blue", recommended: true },
				{ value: "red", label: "Red" },
				{ value: "green", label: "Green" },
			],
		},
		{
			id: "extras",
			label: "Extras",
			prompt: "Which extras?",
			type: "multi",
			options: [
				{ value: "a", label: "Alpha" },
				{ value: "b", label: "Beta" },
				{ value: "c", label: "Gamma" },
			],
		},
		{
			id: "when",
			label: "When",
			prompt: "When?",
			type: "single",
			options: [
				{ value: "now", label: "Now" },
				{ value: "later", label: "Later" },
			],
		},
	],
};
const ALL_IDS = PARAMS.questions.map((question) => question.id);

type Ctx = Awaited<ReturnType<typeof setup>>;

/** Open the form, send one request for it and return the bridge's reply, then end the flow if it is still open. */
async function attempt(
	call: "submit" | "cancel",
	fields: Json,
	params: Json = PARAMS
) {
	const ctx = await setup();
	const pending = open(ctx, "call", params);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const reply = await ctx.hub.request(call, { flowId, opId: "op", ...fields });
	if (!reply.ok) {
		// A refusal leaves the flow open: the form may try again; end it for the test.
		const state = await ctx.hub.request("state", { flowId });
		assert.equal(state.result.status, "open");
		await ctx.hub.request("cancel", { flowId, opId: "end" });
	}
	const result = await pending;
	const closed = ctx.hub.last("closed") as Json;
	await ctx.stop();
	return { reply, result, closed };
}

/** A request that the extension accepts: what the agent gets, its summary and the journal at the original call. */
async function run(
	call: "submit" | "cancel",
	fields: Json,
	params: Json = PARAMS
) {
	const { reply, result, closed } = await attempt(call, fields, params);
	assert.equal(reply.ok, true);
	return {
		reply,
		result,
		summary: summarizeResult(result),
		closed,
		history: journalOf(params, result),
	};
}

const answer = (response: Json) =>
	run("submit", { response: { kind: "answer", ...response } });
const refused = async (response: Json) => {
	const { reply } = await attempt("submit", {
		response: { kind: "answer", ...response },
	});
	assert.equal(reply.ok, false);
	assert.equal(reply.error.code, "invalid_answer");
	return reply.error.message as string;
};

/** The completion goes to the history the way the tool does it, so the journal can be read back by question. */
function journalOf(
	params: Json,
	result: Parameters<typeof summarizeResult>[0]
) {
	const manager = SessionManager.inMemory();
	const pi = {
		appendEntry: (type: string, data: unknown) => {
			manager.appendCustomEntry(type, data);
		},
	};
	const requestId = appendAskHistoryRequest(
		pi,
		"call",
		createInitialState(params as never),
		false
	);
	appendAskHistoryCompletion(pi, { requestId, result });
	return readAskHistory(manager.getBranch());
}

const statuses = (history: ReturnType<typeof journalOf>) =>
	Object.fromEntries(
		history.map((record) => [record.questionId, record.status])
	);

test("single and multi answers: values, labels and positions; the recommendation selects nothing", async () => {
	// The flow record marks Blue as recommended; an answer that does not pick it does not get it.
	const { result, summary, history, reply } = await answer({
		answers: {
			color: { values: ["red"] },
			extras: { values: ["c", "a"] },
		},
	});
	assert.equal(reply.result.outcome, "answered");
	assert.equal(result.cancelled, false);
	assert.deepEqual(
		{ ...result.answers.color },
		{
			values: ["red"],
			labels: ["Red"],
			indices: [2],
			customText: undefined,
			note: undefined,
			optionNotes: undefined,
		}
	);
	assert.deepEqual(result.answers.extras.values, ["c", "a"]);
	assert.deepEqual(result.answers.extras.indices, [3, 1]);
	assert.equal(result.skippedQuestionIds, undefined);
	assert.match(summary, /Color: Red/);
	assert.doesNotMatch(summary, /Blue/);
	assert.deepEqual(statuses(history), {
		color: "answered",
		extras: "answered",
		when: "skipped",
	});
	assert.equal(
		(history[0] as Json).answer.labels[0],
		"Red",
		"the journal keeps the answer at the original call"
	);
});

test("an unanswered question is neither in the answers nor in the skipped list, and says so", async () => {
	const { result, summary, history } = await answer({
		answers: { color: { values: ["blue"] } },
	});
	assert.deepEqual(Object.keys(result.answers), ["color"]);
	assert.equal(result.skippedQuestionIds, undefined);
	assert.deepEqual(
		result.questions.map((question) => question.id),
		ALL_IDS
	);
	assert.match(summary, /Extras: \(no answer\)/);
	assert.match(summary, /When: \(no answer\)/);
	assert.doesNotMatch(summary, /skipped/);
	// Real semantics: once the form is completed, a question with no answer and no skip is journaled as "skipped".
	assert.equal(statuses(history).extras, "skipped");
});

test("a custom answer alone on a single question has no values; on a multi question it joins them", async () => {
	const { result, summary } = await answer({
		answers: {
			color: { customText: "Teal, please" },
			extras: { values: ["a"], customText: "Delta" },
		},
	});
	// Real semantics: the custom text is also listed as a value of the answer, after the chosen options.
	assert.equal(result.answers.color.customText, "Teal, please");
	assert.deepEqual(result.answers.color.values, ["Teal, please"]);
	assert.equal(result.answers.extras.customText, "Delta");
	assert.deepEqual(result.answers.extras.values, ["a", "Delta"]);
	assert.match(summary, /Color: .*Teal, please/);
	assert.match(summary, /Extras: .*Alpha/);
	assert.match(summary, /Extras: .*Delta/);
});

test("a single question with a value and custom text, or a value and custom images, is refused and stays open", async () => {
	assert.match(
		await refused({
			answers: { color: { values: ["red"], customText: "Teal" } },
		}),
		/cannot combine a selected value and custom text/
	);
	assert.match(
		await refused({
			answers: {
				color: {
					values: ["red"],
					customImages: [{ id: "i", mimeType: "image/png", data: "AAAA" }],
				},
			},
		}),
		/cannot combine a selected value and custom images/
	);
});

test("a note alone on an unanswered question is kept, reported, and is not a committed answer in the history", async () => {
	const { result, summary, history } = await answer({
		answers: { color: { note: "Ask the lead first" } },
	});
	assert.deepEqual(
		{ ...result.answers.color },
		{
			values: [],
			labels: [],
			indices: [],
			customText: undefined,
			note: "Ask the lead first",
			optionNotes: undefined,
		}
	);
	assert.equal(result.skippedQuestionIds, undefined);
	assert.match(summary, /Color note: Ask the lead first/);
	// Real semantics: notes alone are not a committed answer, so the journal lists the question as skipped.
	assert.equal(statuses(history).color, "skipped");
	assert.equal(
		(history[0] as Json).answer.note,
		"Ask the lead first",
		"the note itself is kept"
	);
});

test("notes on selected and on unselected options are both kept; an empty note is dropped", async () => {
	const { result, summary } = await answer({
		answers: {
			color: {
				values: ["blue"],
				note: "Both look fine",
				optionNotes: {
					blue: "Matches the sign",
					green: "Only if it is cheaper",
					red: "   ",
				},
			},
		},
	});
	assert.deepEqual(result.answers.color.optionNotes, {
		blue: "Matches the sign",
		green: "Only if it is cheaper",
	});
	assert.equal(result.answers.color.note, "Both look fine");
	assert.match(summary, /Color note: Both look fine/);
	assert.match(summary, /Color \/ Blue note: Matches the sign/);
	assert.match(
		summary,
		/Color \/ green \(not selected\) note: Only if it is cheaper/
	);
	assert.doesNotMatch(summary, /Red/);
	assert.match(
		await refused({
			answers: { color: { values: ["blue"], optionNotes: { nope: "x" } } },
		}),
		/Unknown option note value "nope"/
	);
});

test("changing a single question to multi allows two values and the result reports the presented type", async () => {
	const { result, summary, history } = await answer({
		types: { color: "multi" },
		answers: { color: { values: ["blue", "red"] } },
	});
	assert.deepEqual(result.answers.color.values, ["blue", "red"]);
	const color = result.questions.find((question) => question.id === "color");
	assert.deepEqual(
		{ type: color?.type, presentedType: color?.presentedType },
		{ type: "single", presentedType: "multi" }
	);
	assert.match(summary, /presented as multi-select/);
	const record = history.find((item) => item.questionId === "color");
	assert.equal(record?.question.type, "single");
	assert.equal(record?.question.presentedType, "multi");
	assert.equal(record?.status, "answered");
});

test("changing a multi question to single with one value reports the presented type; two values stay refused", async () => {
	const { result } = await answer({
		types: { extras: "single" },
		answers: { extras: { values: ["b"] } },
	});
	const extras = result.questions.find((question) => question.id === "extras");
	assert.deepEqual(
		{ type: extras?.type, presentedType: extras?.presentedType },
		{ type: "multi", presentedType: "single" }
	);
	assert.match(
		await refused({
			types: { extras: "single" },
			answers: { extras: { values: ["a", "b"] } },
		}),
		/accepts only one selected value/
	);
});

test("a type equal to the current one changes nothing, a skipped question's type is ignored, bad types are refused", async () => {
	const same = await answer({
		types: { color: "single", extras: "multi" },
		answers: { color: { values: ["red"] } },
	});
	assert.ok(same.result.questions.every((question) => !question.presentedType));
	const ignored = await answer({
		types: { color: "multi" },
		skipped: ["color"],
		answers: {},
	});
	assert.deepEqual(ignored.result.skippedQuestionIds, ["color"]);
	assert.equal(
		ignored.result.questions.find((question) => question.id === "color")
			?.presentedType,
		undefined
	);
	assert.match(
		await refused({ types: { ghost: "multi" }, answers: {} }),
		/Unknown question id "ghost"/
	);
	assert.match(
		await refused({ types: { color: "many" }, answers: {} }),
		/must be "single" or "multi"/
	);
	assert.match(
		await refused({ types: ["multi"], answers: {} }),
		/must be an object/
	);
});

test("skipped questions come back in their original order, whatever order the form sent", async () => {
	const { result, summary, history } = await answer({
		skipped: ["when", "color"],
		answers: { extras: { values: ["a"] } },
	});
	assert.deepEqual(result.skippedQuestionIds, ["color", "when"]);
	assert.deepEqual(
		result.questions.map((question) => question.id),
		ALL_IDS
	);
	assert.deepEqual(Object.keys(result.answers), ["extras"]);
	assert.match(summary, /Color: \(skipped\)/);
	assert.match(summary, /When: \(skipped\)/);
	assert.deepEqual(statuses(history), {
		color: "skipped",
		extras: "answered",
		when: "skipped",
	});
});

test("a skipped question that also has an answer, a duplicate or an unknown skipped id is refused", async () => {
	assert.match(
		await refused({
			skipped: ["color"],
			answers: { color: { values: ["red"] } },
		}),
		/cannot be both answered and skipped/
	);
	assert.match(
		await refused({ skipped: ["color", "color"], answers: {} }),
		/must be unique/
	);
	assert.match(
		await refused({ skipped: ["ghost"], answers: {} }),
		/skipped question id is unknown/
	);
});

test("skipping every question is a valid, explicit answer: all skipped, no answers, a complete journal", async () => {
	const { result, summary, history, reply, closed } = await answer({
		skipped: [...ALL_IDS].reverse(),
		answers: {},
	});
	assert.equal(reply.result.outcome, "answered");
	assert.equal(closed.outcome, "answered");
	assert.equal(result.cancelled, false);
	assert.deepEqual(result.answers, {});
	assert.deepEqual(result.skippedQuestionIds, ALL_IDS);
	assert.deepEqual(
		result.questions.map((question) => question.id),
		ALL_IDS
	);
	assert.equal(result.error, undefined);
	assert.equal(summary.split("\n").length, ALL_IDS.length);
	assert.match(summary, /\(skipped\)/);
	assert.deepEqual(statuses(history), {
		color: "skipped",
		extras: "skipped",
		when: "skipped",
	});
	assert.ok(history.every((record) => record.error === undefined));
});

test("the submit comment is recorded for a submit and never for a cancel, and a blank one is dropped", async () => {
	const submitted = await answer({
		comment: "Thanks, go ahead",
		answers: { color: { values: ["blue"] } },
	});
	assert.equal(submitted.result.comment, "Thanks, go ahead");
	assert.match(submitted.summary, /Comment: Thanks, go ahead/);
	const blank = await answer({
		comment: "  \n ",
		answers: { color: { values: ["blue"] } },
	});
	assert.equal(blank.result.comment, undefined);
	assert.doesNotMatch(blank.summary, /Comment/);
	// The cancel comment is the cancel action's own: a submit comment is not part of a cancel request at all.
	const cancelled = await run("cancel", { comment: "Not now" });
	assert.equal(cancelled.reply.result.outcome, "cancelled");
	assert.equal(cancelled.result.cancelled, true);
	assert.equal(cancelled.result.comment, "Not now");
	assert.deepEqual(cancelled.result.answers, {});
	assert.match(cancelled.summary, /Comment: Not now/);
	assert.equal(cancelled.closed.outcome, "cancelled");
	assert.ok(cancelled.history.every((record) => record.status === "cancelled"));
	const silent = await run("cancel", { comment: "   " });
	assert.equal(silent.result.cancelled, true);
	assert.equal(silent.result.comment, undefined);
	const bare = await run("cancel", {});
	assert.equal(bare.result.comment, undefined);
});

test("a cancel response sent as a submit keeps its own comment and never the answers' one", async () => {
	const { result } = await run("submit", {
		response: { kind: "cancel", comment: "Changed my mind" },
	});
	assert.equal(result.cancelled, true);
	assert.equal(result.comment, "Changed my mind");
	const { reply } = await attempt("submit", {
		response: { kind: "answer", comment: 7, answers: {} },
	});
	assert.equal(reply.ok, false);
	assert.equal(reply.error.code, "invalid_answer");
});

test("the two review comments stay in their own slots of the state", () => {
	const state = createInitialState(PARAMS as never);
	const submitted = applyRemoteAskResponse(state, {
		kind: "answer",
		comment: "for the answers",
		answers: { color: { values: ["red"] } },
	});
	assert.equal(submitted.ok, true);
	assert.deepEqual(submitted.state.submitNotes, {
		submit: "for the answers",
	});
	const cancelled = applyRemoteAskResponse(state, {
		kind: "cancel",
		comment: "for the cancel",
	});
	assert.equal(cancelled.ok, true);
	assert.deepEqual(cancelled.state.submitNotes, { cancel: "for the cancel" });
	assert.equal(cancelled.state.cancelled, true);
});

test("a refused answer leaves the flow open for another try with a new operation", async () => {
	const ctx: Ctx = await setup();
	const pending = open(ctx, "call", PARAMS);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const bad = await ctx.hub.request("submit", {
		flowId,
		opId: "one",
		response: {
			kind: "answer",
			skipped: ["color"],
			answers: { color: { values: ["red"] } },
		},
	});
	assert.equal(bad.ok, false);
	const good = await ctx.hub.request("submit", {
		flowId,
		opId: "two",
		response: { kind: "answer", skipped: ["color"], answers: {} },
	});
	assert.equal(good.ok, true);
	const result = await pending;
	assert.deepEqual(result.skippedQuestionIds, ["color"]);
	assert.equal((ctx.hub.last("closed") as Json).opId, "two");
	await ctx.stop();
});
