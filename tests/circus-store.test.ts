import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error The window loads this file as it is, without types.
import { createStore } from "../circus/store.js";

interface Draft {
	text: string;
	value?: { answers: Record<string, unknown>; cancelled: string[] };
}

const option = (value: string) => ({ value, label: value });
const place = {
	key: "place",
	prompt: "Where?",
	options: [option("host"), option("page")],
};
const name = { key: "name", prompt: "Which name?", options: [] };

function setUp(send: () => Promise<void> = () => Promise.resolve()) {
	const draft: Draft = { text: "" };
	const circus = {
		draft: {
			get: () => draft.value,
			set: (value: Draft["value"], text: string) =>
				Object.assign(draft, { value, text }),
		},
		kit: { fileName: () => "sketch.png" },
	};
	const group = { id: "g1", title: "Drafts", questions: [place, name], send };
	const store = createStore(circus, () => undefined);
	store.setGroups([group]);
	return { circus, draft, group, store };
}

test("a second choice of the same option takes it back", () => {
	const { store } = setUp();
	store.pick(place, 0);
	store.pick(place, 1);
	assert.deepEqual(store.answerOf(place).picked, ["page"]);
	store.pick(place, 1);
	assert.deepEqual(store.answerOf(place).picked, []);
});

test("the answers are there after a restart", () => {
	const { circus, store } = setUp();
	store.change(name, { text: "drafts.json" });
	const next = createStore(circus, () => undefined);
	assert.equal(next.answerOf(name).text, "drafts.json");
});

test("the draft drops the answers to a question that does not wait any more", () => {
	const { draft, group, store } = setUp();
	store.change(name, { text: "drafts.json", files: ["attachment:1"] });
	store.setGroups([]);
	assert.deepEqual(draft, { value: { answers: {}, cancelled: [] }, text: "" });

	// The message of the user did not arrive, so the question waits again.
	store.setGroups([group]);
	assert.equal(draft.text, "drafts.json");
});

test("a failure keeps the answers and says why, and the next try sends them", async () => {
	let failure: Error | undefined = new Error("No connection");
	const { group, store } = setUp(() =>
		failure ? Promise.reject(failure) : Promise.resolve()
	);
	store.pick(place, 0);
	await store.send([group]);
	assert.equal(store.faults.get("g1").message, "No connection");
	assert.equal(store.isSending(group), false);
	assert.deepEqual(store.answerOf(place).picked, ["host"]);

	failure = undefined;
	await store.retry([group]);
	assert.equal(store.faults.size, 0);
	assert.deepEqual(store.answerOf(place).picked, []);
});

test("the next try after a failed cancel cancels, and an answer after it can be sent", async () => {
	const { group, store } = setUp();
	const acts: string[] = [];
	const cancel = () => {
		acts.push("cancel");
		return Promise.reject(new Error("No connection"));
	};
	const asked = { ...group, cancel };
	store.setGroups([asked]);
	await store.cancel(asked);
	assert.equal(
		store.faults.get("g1").title,
		"The questions were not cancelled"
	);
	await store.retry([asked]);
	assert.deepEqual(acts, ["cancel", "cancel"]);

	store.pick(place, 0);
	assert.equal(store.faults.size, 0);
	assert.deepEqual(store.ready(), [asked]);
});

test("what the user does with a group while another one goes counts", async () => {
	const { group, store } = setUp(() =>
		Promise.reject(new Error("No connection"))
	);
	const sent: string[] = [];
	const change = { key: "change", prompt: "What changes?", options: [] };
	const second = {
		id: "g2",
		title: "Names",
		questions: [change],
		send: () => {
			sent.push("g2");
			return Promise.reject(new Error("No connection"));
		},
	};
	store.setGroups([group, second]);
	store.pick(place, 0);
	store.change(change, { text: "nothing" });
	await store.send([group, second]);
	assert.deepEqual(sent, ["g2"]);

	const retry = store.retry([group, second]);
	store.change(change, { text: "the name" });
	await retry;
	assert.deepEqual(sent, ["g2"]);

	const send = store.send([group, second]);
	await store.cancel(second);
	await send;
	assert.deepEqual(sent, ["g2"]);
});

test("cancelled questions of the text come back with their answers", async () => {
	const { group, store } = setUp();
	store.pick(place, 0);
	await store.cancel(group);
	assert.deepEqual(store.waiting(), []);
	store.reopen(group);
	assert.deepEqual(store.waiting(), [group]);
	assert.equal(store.count(group), 1);
});
