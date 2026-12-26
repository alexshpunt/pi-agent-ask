import assert from "node:assert/strict";
import test from "node:test";
import { appendAskHistoryRequest } from "../src/ask-history.ts";
import { registerAskTool } from "../src/ask-tool.ts";
import { createBackgroundAskRuntime } from "../src/background-ask.ts";
import {
	CIRCUS_DATA_EVENT,
	CIRCUS_SWITCH_EVENT,
	registerCircusForms,
} from "../src/circus-forms.ts";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import { getAskConfigStore } from "../src/config/store.ts";
import { createRemoteAskRuntime } from "../src/remote-ask.ts";
import { createInitialState } from "../src/state/create.ts";
import { registerWaitForAnswersTool } from "../src/wait-for-answers-tool.ts";
import { eventBus } from "./fixtures/gui-bridge-hub.ts";

getAskConfigStore().setConfig({
	...DEFAULT_ASK_CONFIG,
	notifications: { ...DEFAULT_ASK_CONFIG.notifications, enabled: false },
});

const questions = [
	{
		id: "color",
		prompt: "Choose a color",
		options: [
			{ value: "red", label: "Red" },
			{ value: "blue", label: "Blue" },
		],
	},
];
const blue = { kind: "answer", answers: { color: { values: ["blue"] } } };

/** The question tools on a fake Pi in RPC mode, as Circus starts it. */
function harness(options: { branch?: any[]; idle?: boolean } = {}) {
	const branch: any[] = options.branch ?? [];
	const state = { idle: options.idle ?? false, aborted: false };
	const tools = new Map<string, any>();
	const handlers = new Map<string, ((...args: any[]) => any)[]>();
	const messages: any[] = [];
	const prompts: any[] = [];
	const errors: string[] = [];
	const events = eventBus();
	const processEnd = {
		isNear: false,
		watch: () => undefined,
		dispose: () => undefined,
	};
	const pi = {
		events,
		registerCommand: () => undefined,
		registerTool: (tool: any) => tools.set(tool.name, tool),
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, data });
		},
		sendMessage: (message: any, sent: any) =>
			messages.push({ ...message, ...sent }),
		sendUserMessage: (content: any) => prompts.push(content),
		on: (name: string, handler: (...args: any[]) => any) =>
			handlers.set(name, [...(handlers.get(name) ?? []), handler]),
	};
	const ctx = {
		mode: "rpc",
		cwd: process.cwd(),
		signal: undefined,
		isIdle: () => state.idle,
		abort: () => {
			state.aborted = true;
		},
		sessionManager: { getBranch: () => branch, getEntries: () => branch },
		ui: {
			notify: (text: string, level: string) =>
				level === "error" && errors.push(text),
			setWidget: () => undefined,
			setStatus: () => undefined,
		},
	};
	const emit = (name: string, event: unknown) =>
		handlers.get(name)?.map((handler) => handler(event, ctx));
	const remoteAsk = createRemoteAskRuntime(events);
	const queue = createBackgroundAskRuntime(pi as never, remoteAsk);
	registerAskTool(pi as never, remoteAsk, queue);
	registerWaitForAnswersTool(pi as never, queue);
	registerCircusForms(pi as never, remoteAsk, queue, processEnd);
	emit("session_start", { reason: "startup" });
	queue.restore(ctx as never);

	const requests = () =>
		branch
			.filter((entry) => entry.customType === "ask:history-request")
			.map((entry) => entry.data);
	return {
		state,
		processEnd,
		messages,
		prompts,
		errors,
		emit,
		pi,
		switchForm: (on: boolean, name = "ask-user") =>
			events.emit(CIRCUS_SWITCH_EVENT, { name, on }),
		answer: (requestId: string, response: unknown = blue) =>
			events.emit(CIRCUS_DATA_EVENT, {
				name: "ask-user",
				type: "ask:answer",
				data: { requestId, response },
			}),
		ask: (id: string, background = false, signal?: AbortSignal) =>
			tools
				.get("ask_user")
				.execute(id, { questions, background }, signal, undefined, ctx),
		waitForAnswers: () =>
			tools
				.get("wait_for_answers")
				.execute("wait", {}, undefined, undefined, ctx),
		/** The questions that the window of Circus shows. */
		open: () => {
			const done = new Set(
				branch
					.filter((entry) => entry.customType === "ask:history-completed")
					.map((entry) => entry.data.requestId)
			);
			return requests()
				.map((request) => request.requestId)
				.filter((id) => !done.has(id));
		},
		async opened(count: number): Promise<string[]> {
			while (this.open().length < count) {
				await new Promise((resolve) => setImmediate(resolve));
			}
			return this.open();
		},
	};
}

const needsUser = (response: any) =>
	response.details.cancelled === true &&
	response.details.questions.length === 1 &&
	Object.keys(response.details.answers).length === 0;

test("a question waits for the answer from the window", async () => {
	const h = harness();
	h.switchForm(true);
	const asked = h.ask("call");
	const [requestId] = await h.opened(1);
	h.answer(requestId);
	const response = await asked;
	assert.deepEqual(response.details.answers.color.labels, ["Blue"]);
	assert.deepEqual(h.open(), []);
});

test("the user can answer the second of two open questions first", async () => {
	const h = harness();
	h.switchForm(true);
	const first = h.ask("first");
	await h.opened(1);
	const second = h.ask("second");
	const [firstId, secondId] = await h.opened(2);
	h.answer(secondId);
	assert.equal((await second).details.cancelled, false);
	assert.deepEqual(h.open(), [firstId]);
	h.answer(firstId, { kind: "cancel" });
	assert.equal((await first).details.cancelled, true);
	assert.equal(h.state.aborted, true, "a cancelled question ends the turn");
});

test("an answer that does not fit the question leaves it open", async () => {
	const h = harness();
	h.switchForm(true);
	const asked = h.ask("call");
	const [requestId] = await h.opened(1);
	h.answer(requestId, {
		kind: "answer",
		answers: { color: { values: ["green"] } },
	});
	assert.deepEqual(h.open(), [requestId]);
	assert.equal(h.errors.length, 1);
	h.answer(requestId);
	await asked;
});

test("without the form the agent has to ask in its message", async () => {
	const h = harness();
	assert(needsUser(await h.ask("before")));
	h.switchForm(true, "another-extension");
	assert(needsUser(await h.ask("other")));
	h.switchForm(true);
	h.switchForm(false);
	assert(needsUser(await h.ask("after")));
	assert(needsUser(await h.ask("background", true)));
});

test("a waiting agent gets its question back when the form goes off", async () => {
	const h = harness();
	h.switchForm(true);
	const asked = h.ask("call");
	await h.opened(1);
	h.switchForm(false);
	const response = await asked;
	assert(needsUser(response));
	assert.equal(h.state.aborted, false, "the agent goes on");
	assert.deepEqual(h.open(), []);
});

test("a background question does not stop the agent, and its answer comes later", async () => {
	const h = harness();
	h.switchForm(true);
	const receipt = await h.ask("call", true);
	assert.equal(receipt.details.status, "queued");
	h.state.idle = true;
	h.answer(receipt.details.requestId);
	assert.equal(h.messages.length, 1);
	assert.equal(h.messages[0].triggerTurn, true);
	assert.deepEqual(h.messages[0].details.result.answers.color.values, ["blue"]);
});

test("a working agent gets its background question back when the form goes off", async () => {
	const h = harness();
	h.switchForm(true);
	await h.ask("call", true);
	const waiting = h.waitForAnswers();
	h.switchForm(false);
	const { details } = await waiting;
	assert.equal(details.status, "complete");
	assert.equal(typeof details.results[0].error, "string");
	assert.deepEqual(h.open(), []);
});

test("an idle agent is not woken, and its question returns with the form", async () => {
	const h = harness();
	h.switchForm(true);
	const { requestId } = (await h.ask("call", true)).details;
	h.state.idle = true;
	h.switchForm(false);
	assert.deepEqual(h.open(), [requestId]);
	assert.deepEqual(h.messages, []);
	h.switchForm(true);
	h.answer(requestId);
	assert.equal(h.messages.length, 1);
	assert.deepEqual(h.open(), []);
});

test("a message of the user releases the wait and keeps the question", async () => {
	const h = harness();
	h.switchForm(true);
	const { requestId } = (await h.ask("call", true)).details;
	const waiting = h.waitForAnswers();
	h.emit("input", { source: "rpc" });
	assert.equal((await waiting).details.status, "deferred");
	assert.deepEqual(h.open(), [requestId]);
});

test("a question stays open when Pi ends, and not when the user stops the agent", async () => {
	const h = harness();
	h.switchForm(true);
	const stop = new AbortController();
	const stopped = h.ask("stopped", false, stop.signal);
	await h.opened(1);
	stop.abort();
	assert.equal((await stopped).details.cancelled, true);
	assert.deepEqual(h.open(), []);

	const end = new AbortController();
	const left = h.ask("left", false, end.signal);
	const [requestId] = await h.opened(1);
	h.processEnd.isNear = true;
	end.abort();
	await assert.rejects(left, /question stays open/);
	assert.deepEqual(h.open(), [requestId]);
});

test("an answer reaches the agent after Pi stopped and started again", () => {
	const branch: any[] = [];
	const requestId = appendAskHistoryRequest(
		{
			appendEntry: (customType, data) =>
				branch.push({ type: "custom", customType, data }),
		},
		"call",
		createInitialState({ questions }),
		false
	);
	const h = harness({ branch, idle: true });
	h.switchForm(true);
	h.answer(requestId);
	assert.equal(h.prompts.length, 1);
	assert(String(h.prompts[0]).includes("Blue"));
	assert.deepEqual(h.open(), []);
	h.answer(requestId);
	assert.equal(h.prompts.length, 1, "a second answer changes nothing");
});
