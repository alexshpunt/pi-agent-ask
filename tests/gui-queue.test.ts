import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerAskTool } from "../src/ask-tool.ts";
import { createBackgroundAskRuntime } from "../src/background-ask.ts";
import {
	ASK_GUI_DRAFT_ENTRY,
	ASK_QUEUED_ENTRY,
} from "../src/background-ask-state.ts";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import { getAskConfigStore } from "../src/config/store.ts";
import { registerWaitForAnswersTool } from "../src/wait-for-answers-tool.ts";
import { type Json, open, setup } from "./fixtures/gui-bridge-hub.ts";

getAskConfigStore().setConfig({
	...DEFAULT_ASK_CONFIG,
	notifications: { ...DEFAULT_ASK_CONFIG.notifications, enabled: false },
});

const form = (id: string, title = id) => ({
	title,
	background: true,
	questions: [
		{
			id,
			prompt: `Choose ${id}?`,
			options: [
				{ value: "yes", label: "Yes" },
				{ value: "no", label: "No" },
			],
		},
	],
});
const answer = (id: string) => ({
	kind: "answer",
	answers: { [id]: { values: ["yes"] } },
});

/** The extension's tools and queue on a fake Pi, shown through the real bridge to a fake broker. */
async function harness(options: { branch?: any[]; idle?: boolean } = {}) {
	const ctx = await setup();
	const branch: any[] = options.branch ?? [];
	const tools = new Map<string, any>();
	const messages: any[] = [];
	const handlers = new Map<string, (...args: any[]) => any>();
	const state = { idle: options.idle ?? false };
	const pi = {
		registerCommand: () => undefined,
		registerTool: (tool: any) => tools.set(tool.name, tool),
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, data });
		},
		sendMessage: (message: any, sendOptions: any) => {
			messages.push({ ...message, triggerTurn: sendOptions.triggerTurn });
			branch.push({ type: "custom_message", ...message });
		},
		on: (name: string, handler: (...args: any[]) => any) => {
			handlers.set(name, handler);
		},
		events: ctx.bus,
	};
	const piCtx = {
		mode: "rpc",
		cwd: process.cwd(),
		abort: () => undefined,
		isIdle: () => state.idle,
		signal: undefined,
		sessionManager: { getBranch: () => branch },
		ui: {
			notify: () => undefined,
			setWidget: () => undefined,
			setStatus: () => undefined,
		},
	};
	const queue = createBackgroundAskRuntime(pi as never, ctx.runtime);
	queue.attachGui(ctx.bridge);
	registerAskTool(pi as never, ctx.runtime, queue);
	registerWaitForAnswersTool(pi as never, queue);
	const ask = async (id: string, params: Json = form(id)) => {
		const response = await tools
			.get("ask_user")
			.execute(id, params, undefined, undefined, piCtx);
		if (response.details?.status === "queued") {
			// The record travels over the socket; wait until the broker has it.
			await ctx.hub.until(
				() => flowOf(ctx, response.details.requestId) !== undefined,
				"the queued flow"
			);
		}
		return response;
	};
	const wait = (signal?: AbortSignal) =>
		tools.get("wait_for_answers").execute("wait", {}, signal, undefined, piCtx);
	return {
		...ctx,
		branch,
		messages,
		handlers,
		state,
		queue,
		piCtx,
		ask,
		wait,
		async stop() {
			queue.dispose();
			await ctx.stop();
		},
	};
}

const flows = (h: { hub: { records: Json[] } }) => {
	const snapshot = h.hub.records.filter((r) => r.type === "snapshot").at(-1);
	const changes = h.hub.records.filter(
		(r) => r.type === "flow" && r.epoch === snapshot?.epoch
	);
	const byId = new Map<string, Json>(
		(snapshot?.flows ?? []).map((flow: Json) => [flow.flowId, flow])
	);
	for (const record of changes) {
		byId.set(record.flow.flowId, record.flow);
	}
	return byId;
};
const flowOf = (h: Parameters<typeof flows>[0], requestId: string) =>
	[...flows(h).values()].find((flow) => flow.requestId === requestId);

test("a background ask in a GUI session is queued at once and shown as a background flow", async () => {
	const h = await harness();
	const response = await h.ask("first");
	assert.equal(response.details.status, "queued");
	assert.equal(response.details.pendingRequests, 1);
	assert.match(response.content[0].text, /Queued ask_user/);
	const flow = flowOf(h, response.details.requestId);
	assert.equal(flow?.background, true);
	assert.equal(flow?.title, "first");
	assert.equal(typeof flow?.order, "number");
	assert.equal(
		(h.hub.last("snapshot") as Json).aside,
		false,
		"the queue starts in view"
	);
	// The agent got a receipt and nothing else: no answer, no message.
	assert.equal(h.messages.length, 0);
	await h.stop();
});

test("without a connected GUI a background ask stays noninteractive", async () => {
	const h = await harness();
	h.hub.socket?.destroy();
	await h.hub.until(() => !h.bridge.connected, "the loss");
	const response = await h.ask("lost");
	assert.equal(response.structuredContent.cancelled, true);
	assert.equal(response.details.status, undefined);
	await assert.rejects(
		h.wait(),
		/requires interactive TUI mode or a connected GUI/
	);
	await h.stop();
});

test("foreground and background forms share one surface in arrival order", async () => {
	const h = await harness();
	const first = (await h.ask("first")).details.requestId;
	const foreground = open(h, "fg");
	await h.hub.until(
		() => [...flows(h).values()].some((f) => f.toolCallId === "fg"),
		"the foreground flow"
	);
	const second = (await h.ask("second")).details.requestId;
	const orders = [first, "fg", second].map((id) => {
		const flow =
			flowOf(h, id) ?? [...flows(h).values()].find((f) => f.toolCallId === id);
		return flow?.order as number;
	});
	assert.deepEqual(
		[...orders].sort((a, b) => a - b),
		orders
	);
	assert.equal(new Set(orders).size, 3);
	assert.equal(flows(h).get("tool:fg")?.background, undefined);
	await h.hub.request("cancel", { flowId: "tool:fg", opId: "x" });
	await foreground;
	await h.stop();
});

test("put aside keeps the forms, resume places them behind a form that arrived meanwhile", async () => {
	const h = await harness();
	const first = (await h.ask("first")).details.requestId;
	const aside = await h.hub.request("queue", { action: "aside" });
	assert.deepEqual(aside.result, { aside: true });
	assert.equal((h.hub.last("snapshot") as Json).aside, true);
	assert(flowOf(h, first), "the form stays on the wire while it is aside");
	assert.deepEqual(
		h.branch.filter((e) => e.customType === "ask:queue-ui").map((e) => e.data),
		[{ hidden: true }]
	);
	// A foreground form arrives while the queue is aside, then the queue is resumed.
	const foreground = open(h, "fg");
	await h.hub.until(() => flows(h).has("tool:fg"), "the foreground flow");
	const before = flowOf(h, first)?.order as number;
	await h.hub.request("queue", { action: "resume" });
	assert.equal((h.hub.last("snapshot") as Json).aside, false);
	const flowsNow = flows(h);
	assert(
		(flowOf(h, first)?.order as number) >
			(flowsNow.get("tool:fg")?.order as number),
		"a resumed queue takes its place behind the foreground form"
	);
	assert(
		(flowOf(h, first)?.order as number) > before,
		"resume gives a new place"
	);
	await h.hub.request("cancel", { flowId: "tool:fg", opId: "x" });
	await foreground;
	await h.stop();
});

test("a bad queue action is refused and changes nothing", async () => {
	const h = await harness();
	const reply = await h.hub.request("queue", { action: "explode" });
	assert.equal(reply.error.code, "bad-request");
	assert.equal(
		h.branch.filter((e) => e.customType === "ask:queue-ui").length,
		0
	);
	await h.stop();
});

test("wait is released by an answer, which the wait consumes instead of a message", async () => {
	const h = await harness();
	const { requestId } = (await h.ask("first")).details;
	const waiting = h.wait();
	const flow = flowOf(h, requestId) as Json;
	const reply = await h.hub.request("submit", {
		flowId: flow.flowId,
		opId: "o1",
		response: answer("first"),
	});
	assert.equal(reply.ok, true);
	const result = await waiting;
	assert.equal(result.details.status, "complete");
	assert.deepEqual(result.details.results[0].result.answers.first.values, [
		"yes",
	]);
	assert.equal(h.messages.length, 0, "no background-answer message");
	assert.equal((h.hub.last("closed") as Json).outcome, "answered");
	await h.stop();
});

test("a form that arrives during a wait joins it", async () => {
	const h = await harness();
	const first = (await h.ask("first")).details.requestId;
	const waiting = h.wait();
	const second = (await h.ask("second")).details.requestId;
	await h.hub.request("submit", {
		flowId: (flowOf(h, first) as Json).flowId,
		opId: "o1",
		response: answer("first"),
	});
	let done = false;
	waiting.then(() => {
		done = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(done, false, "the wait continues for the new form");
	await h.hub.request("submit", {
		flowId: (flowOf(h, second) as Json).flowId,
		opId: "o2",
		response: answer("second"),
	});
	const result = await waiting;
	assert.equal(result.details.results.length, 2);
	await h.stop();
});

test("putting the queue aside releases a wait without cancelling or answering", async () => {
	const h = await harness();
	const { requestId } = (await h.ask("first")).details;
	const waiting = h.wait();
	await h.hub.request("queue", { action: "aside" });
	const result = await waiting;
	assert.equal(result.details.status, "deferred");
	assert.equal(result.details.reason, "hidden");
	assert.deepEqual(result.details.pendingRequestIds, [requestId]);
	assert.equal(
		(
			await h.hub.request("state", {
				flowId: (flowOf(h, requestId) as Json).flowId,
			})
		).result.status,
		"open"
	);
	await h.stop();
});

test("a user message releases a wait and puts the queue aside; the draft stays", async () => {
	const h = await harness();
	const { requestId } = (await h.ask("first")).details;
	const flowId = (flowOf(h, requestId) as Json).flowId;
	await h.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: { v: 1, step: 0, answers: { first: { values: ["no"] } } },
	});
	const waiting = h.wait();
	h.handlers.get("input")?.({ source: "interactive", text: "hello" });
	const result = await waiting;
	assert.equal(result.details.reason, "user_message");
	await h.hub.until(
		() => (h.hub.last("snapshot") as Json).aside === true,
		"the queue to be put aside"
	);
	const state = await h.hub.request("state", { flowId });
	assert.deepEqual(state.result.draft.answers.first.values, ["no"]);
	await h.stop();
});

test("only an acknowledged composer message for the current wait defers it", async () => {
	const h = await harness();
	const { requestId } = (await h.ask("first")).details;
	const waiting = h.wait();
	await h.hub.until(
		() => typeof (h.hub.last("snapshot") as Json).waitId === "string",
		"an explicit wait"
	);
	const { waitId } = h.hub.last("snapshot") as Json;
	h.handlers.get("input")?.({
		source: "rpc",
		streamingBehavior: "steer",
		text: "unmarked",
	});
	const stale = await h.hub.request("queue", {
		action: "user-message",
		waitId: "old-wait",
	});
	assert.equal(stale.result.aside, false);
	assert.equal((h.hub.last("snapshot") as Json).waitId, waitId);

	const accepted = await h.hub.request("queue", {
		action: "user-message",
		waitId,
	});
	assert.equal(accepted.result.aside, true);
	assert.equal((h.hub.last("snapshot") as Json).waitId, undefined);
	const result = await waiting;
	assert.equal(result.details.reason, "user_message");
	assert.deepEqual(result.details.pendingRequestIds, [requestId]);
	await h.stop();
});

test("an answer to an idle agent wakes it; a cancel is context only and never wakes", async () => {
	const h = await harness({ idle: true });
	const a = (await h.ask("a")).details.requestId;
	const b = (await h.ask("b")).details.requestId;
	await h.hub.request("submit", {
		flowId: (flowOf(h, a) as Json).flowId,
		opId: "o1",
		response: answer("a"),
	});
	await h.hub.request("cancel", {
		flowId: (flowOf(h, b) as Json).flowId,
		opId: "o2",
		comment: "not now",
	});
	assert.deepEqual(
		h.messages.map((m) => m.triggerTurn),
		[true, false]
	);
	assert.match(String(h.messages[1].content), /not now/);
	await h.stop();
});

test("a cancel without a comment is delivered quietly too", async () => {
	const h = await harness({ idle: true });
	const a = (await h.ask("a")).details.requestId;
	await h.hub.request("cancel", {
		flowId: (flowOf(h, a) as Json).flowId,
		opId: "o1",
	});
	assert.deepEqual(
		h.messages.map((m) => m.triggerTurn),
		[false]
	);
	await h.stop();
});

test("a busy agent gets the answer at the next boundary, once", async () => {
	const h = await harness({ idle: false });
	const a = (await h.ask("a")).details.requestId;
	await h.hub.request("submit", {
		flowId: (flowOf(h, a) as Json).flowId,
		opId: "o1",
		response: answer("a"),
	});
	assert.equal(h.messages.length, 0);
	const event = { entries: [] as unknown[] };
	const boundary = h.queue.deliverBoundary(event as never, h.piCtx as never);
	assert.equal(boundary?.entries?.length, 1);
	assert.equal(boundary?.continue, true);
	assert.equal(
		h.queue.deliverBoundary(event as never, h.piCtx as never),
		undefined,
		"a routed answer is not delivered again"
	);
	await h.stop();
});

test("duplicate and racing responses route an answer once", async () => {
	const h = await harness({ idle: true });
	const a = (await h.ask("a")).details.requestId;
	const flowId = (flowOf(h, a) as Json).flowId;
	const first = await h.hub.request("submit", {
		flowId,
		opId: "o1",
		response: answer("a"),
	});
	const again = await h.hub.request("submit", {
		flowId,
		opId: "o1",
		response: answer("a"),
	});
	const other = await h.hub.request("cancel", { flowId, opId: "o2" });
	assert.equal(first.ok, true);
	assert.equal(again.result.duplicate, true);
	assert.equal(other.error.code, "closed");
	assert.equal(other.error.outcome, "answered");
	assert.equal(h.messages.length, 1);
	assert.equal(
		h.branch.filter((e) => e.customType === "ask:queue-completed").length,
		1
	);
	await h.stop();
});

test("an invalid answer leaves the form queued and unanswered", async () => {
	const h = await harness();
	const a = (await h.ask("a")).details.requestId;
	const flowId = (flowOf(h, a) as Json).flowId;
	const bad = await h.hub.request("submit", {
		flowId,
		opId: "o1",
		response: { kind: "answer", answers: { a: { values: ["maybe"] } } },
	});
	assert.equal(bad.error.code, "invalid_answer");
	assert.equal(h.queue.pendingCount(), 1);
	await h.stop();
});

test("drafts are journaled, and a recovered session shows the queue again with its draft and visibility", async () => {
	const first = await harness();
	const a = (await first.ask("a")).details.requestId;
	const flowId = (flowOf(first, a) as Json).flowId;
	const draft = { v: 1, step: 0, answers: { a: { values: ["no"] } } };
	await first.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft,
	});
	await first.hub.request("queue", { action: "aside" });
	assert.equal(
		first.branch.filter((e) => e.customType === ASK_GUI_DRAFT_ENTRY).length,
		1
	);
	const journal = [...first.branch];
	await first.stop();
	// Pi died; a new process restores the same branch and the broker's bridge connects again.
	const second = await harness({ branch: journal });
	second.queue.restore(second.piCtx as never);
	await second.hub.until(
		() => flowOf(second, a) !== undefined,
		"the queued form to be shown again"
	);
	const restored = flowOf(second, a) as Json;
	assert.deepEqual(restored.draft, draft);
	assert.equal((second.hub.last("snapshot") as Json).aside, true);
	// It can still be answered, once.
	const reply = await second.hub.request("submit", {
		flowId: restored.flowId,
		opId: "o9",
		response: answer("a"),
	});
	assert.equal(reply.ok, true);
	assert.equal(second.queue.pendingCount(), 0);
	await second.stop();
});

test("queued file context keeps its basename after a restart; an old journal still shows the text", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ask-context-queue-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "brief.txt");
	const context = "Read this brief before choosing.";
	await writeFile(path, context);

	const first = await harness();
	const params = form("file");
	const question = { ...params.questions[0], context: path };
	let journal: Json[];
	let requestId: string;
	try {
		const response = await first.ask("file", {
			...params,
			questions: [question],
		});
		requestId = response.details.requestId;
		assert.deepEqual(flowOf(first, requestId)?.questions[0].contextSource, {
			kind: "file",
			name: "brief.txt",
		});
		journal = JSON.parse(JSON.stringify(first.branch)) as Json[];
		assert.equal(JSON.stringify(journal).includes(directory), false);
	} finally {
		await first.stop();
	}

	await rm(path);
	for (const backwardCompatible of [false, true]) {
		const branch = structuredClone(journal);
		if (backwardCompatible) {
			const queued = branch.find(
				(entry) => entry.customType === ASK_QUEUED_ENTRY
			);
			assert(queued);
			const { contextSources: _, ...legacy } = queued.data;
			queued.data = legacy;
		}
		const reopened = await harness({ branch });
		try {
			reopened.queue.restore(reopened.piCtx as never);
			await reopened.hub.until(() => flowOf(reopened, requestId) !== undefined);
			const revived = flowOf(reopened, requestId)?.questions[0];
			assert.equal(revived.context, context);
			assert.deepEqual(
				revived.contextSource,
				backwardCompatible ? undefined : { kind: "file", name: "brief.txt" }
			);
		} finally {
			await reopened.stop();
		}
	}
});

test("a queued form is presented when the channel comes up after the restore", async () => {
	const first = await harness();
	const a = (await first.ask("a")).details.requestId;
	const journal = [...first.branch];
	await first.stop();
	const second = await harness({ branch: journal });
	// The channel is down while the session is restored.
	second.hub.socket?.destroy();
	await second.hub.until(() => !second.bridge.connected, "the loss");
	second.queue.restore(second.piCtx as never);
	assert.equal(second.queue.pendingCount(), 1);
	await second.hub.until(
		() => second.bridge.connected && flows(second).size > 0,
		"the reconnect to present the form"
	);
	assert(flowOf(second, a));
	await second.stop();
});

test("a reconnect keeps queued forms and drafts in the new snapshot", async () => {
	const h = await harness();
	const a = (await h.ask("a")).details.requestId;
	const flowId = (flowOf(h, a) as Json).flowId;
	await h.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: { v: 1, step: 0, answers: {} },
	});
	const before = h.hub.hellos;
	h.hub.socket?.destroy();
	await h.hub.until(() => h.hub.hellos > before, "the reconnect");
	await h.hub.until(
		() =>
			(h.hub.last("snapshot") as Json).epoch.endsWith(".2") &&
			((h.hub.last("snapshot") as Json).flows as Json[]).length === 1,
		"the new snapshot"
	);
	const flow = (h.hub.last("snapshot") as Json).flows[0];
	assert.equal(flow.requestId, a);
	assert.equal(flow.revision, 2);
	assert.deepEqual(flow.draft, { v: 1, step: 0, answers: {} });
	await h.stop();
});

test("answers that were completed but not delivered before a restart are delivered after it", async () => {
	const first = await harness({ idle: false });
	const a = (await first.ask("a")).details.requestId;
	await first.hub.request("submit", {
		flowId: (flowOf(first, a) as Json).flowId,
		opId: "o1",
		response: answer("a"),
	});
	const journal = [...first.branch];
	await first.stop();
	const second = await harness({ branch: journal, idle: true });
	second.queue.restore(second.piCtx as never);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(second.messages.length, 1, "delivered once after recovery");
	await second.stop();
});
