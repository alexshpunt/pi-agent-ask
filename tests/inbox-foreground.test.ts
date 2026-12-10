import assert from "node:assert/strict";
import { test } from "node:test";
import { runInboxForeground } from "../src/inbox-foreground.ts";
import { createRemoteAskRuntime } from "../src/remote-ask.ts";
import { createInitialState } from "../src/state/create.ts";

class Events {
	private readonly handlers = new Map<string, Set<(value: unknown) => void>>();
	on(name: string, handler: (value: unknown) => void) {
		const set = this.handlers.get(name) ?? new Set();
		set.add(handler);
		this.handlers.set(name, set);
		return () => set.delete(handler);
	}
	emit(name: string, value: unknown) {
		for (const handler of this.handlers.get(name) ?? []) {
			handler(value);
		}
	}
}

test("an Inbox answer finishes a foreground question waiting for its terminal surface", async () => {
	const events = new Events();
	const remote = createRemoteAskRuntime(events as never);
	let submit: ((value: any) => boolean) | undefined;
	let closed = false;
	let aborted = false;
	const inbox = {
		open: (form: { submit: (value: any) => boolean }) => {
			submit = form.submit;
		},
		close: () => {
			closed = true;
		},
	};
	const state = createInitialState({
		questions: [
			{ id: "q", prompt: "Choose?", options: [{ value: "a", label: "A" }] },
		],
	});
	const result = runInboxForeground({
		inbox: inbox as never,
		remote,
		events: events as never,
		state,
		toolCallId: "call",
		run: (signal) =>
			new Promise((_resolve, reject) =>
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("aborted"));
				})
			),
	});
	assert.equal(
		submit?.({ kind: "answer", answers: { q: { values: ["a"] } } }),
		true
	);
	assert.deepEqual((await result).answers.q.values, ["a"]);
	assert.equal(aborted, true);
	assert.equal(closed, true);
	remote.disposeAll();
});
