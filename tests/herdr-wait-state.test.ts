import assert from "node:assert/strict";
import test from "node:test";
import { beginUserWait, reserveUserWait } from "../src/herdr-wait-state.ts";

test("ending a foreground form cannot clear a separate active answer wait", () => {
	const updates: Array<{ active: boolean; label?: string }> = [];
	const events = {
		emit(_name: string, data: { active: boolean; label?: string }) {
			updates.push(data);
		},
	};
	const endWait = beginUserWait(events, "Waiting for user answers");
	const endForm = beginUserWait(events, "Waiting for user response");
	endForm();
	assert.deepEqual(updates.at(-1), {
		active: true,
		label: "Waiting for user answers",
	});
	assert(!updates.some((update) => !update.active));
	assert.equal(
		updates.length,
		1,
		"Herdr counts every active event as a new owner"
	);
	endWait();
	assert.deepEqual(updates.at(-1), { active: false });
	const count = updates.length;
	assert.equal(
		count,
		2,
		"Every acquired Herdr block needs exactly one release"
	);
	endForm();
	endWait();
	assert.equal(updates.length, count);
});

test("broken status listeners never prevent wait registration or cleanup", () => {
	const events = {
		emit() {
			throw new Error("unavailable");
		},
	};
	const end = beginUserWait(events, "Waiting for user answers");
	assert.doesNotThrow(end);
	assert.doesNotThrow(() => beginUserWait(undefined, "Waiting")());
});

function recorder() {
	const updates: Array<{ active: boolean; label?: string }> = [];
	return {
		updates,
		events: {
			emit(_name: string, data: { active: boolean; label?: string }) {
				updates.push(data);
			},
		},
	};
}

test("a reservation alone publishes nothing, so a call that fails validation leaves no status", () => {
	const { events, updates } = recorder();
	const release = reserveUserWait(events);
	release();
	assert.deepEqual(updates, []);
});

test("a reservation keeps Herdr blocked while one owner hands over to the reserving call", () => {
	const { events, updates } = recorder();
	const endQueue = beginUserWait(events, "Questions awaiting your response");
	const release = reserveUserWait(events);
	endQueue();
	assert.deepEqual(updates, [
		{ active: true, label: "Questions awaiting your response" },
	]);
	const endForm = beginUserWait(events, "Waiting for user response");
	release();
	assert.equal(updates.length, 1);
	endForm();
	assert.deepEqual(updates.at(-1), { active: false });
	assert.equal(updates.length, 2);
});

test("a reservation that never gets a form releases the held status once", () => {
	const { events, updates } = recorder();
	const endQueue = beginUserWait(events, "Questions awaiting your response");
	const release = reserveUserWait(events);
	endQueue();
	release();
	release();
	assert.deepEqual(
		updates.map((update) => update.active),
		[true, false]
	);
});
