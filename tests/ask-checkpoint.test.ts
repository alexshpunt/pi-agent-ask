import assert from "node:assert/strict";
import test from "node:test";
import type {
	ExtensionAPI,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	expandAskCheckpoint,
	registerAskCheckpoint,
} from "../src/ask-checkpoint.ts";
import { validateParams } from "../src/ask-tool-helpers.ts";
import {
	getDeliveredRequestIds,
	restoreQueuedRequests,
	restoreQueueHidden,
} from "../src/background-ask-state.ts";
import { findPendingAskToolCall } from "../src/pending-ask.ts";

const params = {
	questions: [
		{
			id: "q",
			prompt: "Keep the full question?",
			options: [{ value: "yes", label: "Yes" }],
		},
	],
};
function entry(id: string, customType: string, data: unknown): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType,
		data,
	} as SessionEntry;
}
function snapshot(branch: SessionEntry[]): SessionEntry {
	let handler: ((value: unknown) => void) | undefined;
	let output: SessionEntry | undefined;
	const pi = {
		events: {
			on: (_name: string, fn: (value: unknown) => void) => {
				handler = fn;
			},
		},
		appendEntry: (type: string, data: unknown) => {
			output = entry("checkpoint", type, data);
		},
	} as unknown as ExtensionAPI;
	registerAskCheckpoint(pi);
	handler?.({ ctx: { sessionManager: { getBranch: () => branch } } });
	assert.ok(output);
	return output;
}

test("checkpoint keeps latest GUI draft, pending answers, visibility and branch-local tombstones", () => {
	const queued = (id: string) =>
		entry(id, "ask:queued", {
			version: 1,
			requestId: id,
			toolCallId: id,
			params,
			presentSingleAsMulti: false,
		});
	const branch = [
		queued("open"),
		entry("d1", "ask:queue-gui-draft", {
			requestId: "open",
			draft: { text: "old" },
		}),
		entry("d2", "ask:queue-gui-draft", {
			requestId: "open",
			draft: { text: "new" },
		}),
		queued("answered"),
		entry("answer", "ask:queue-completed", {
			requestId: "answered",
			error: "failed",
		}),
		entry("ui", "ask:queue-ui", { hidden: true }),
		entry("dismiss", "ask:pending-dismissed", { toolCallId: "dismissed" }),
	];
	const checkpoint = snapshot(branch);
	const data = (checkpoint as Extract<SessionEntry, { type: "custom" }>)
		.data as { covers: string[]; state: { entries: SessionEntry[] } };
	assert.deepEqual(
		data.covers,
		branch.map((item) => item.id)
	);
	assert.equal(
		data.state.entries.some((item) => item.id === "d1"),
		false
	);
	const replay = expandAskCheckpoint([checkpoint]);
	const requests = restoreQueuedRequests(replay);
	assert.equal(requests.length, 2);
	assert.deepEqual(requests[0].guiDraft, { text: "new" });
	assert.equal(requests[1].completion?.error, "failed");
	assert.equal(restoreQueueHidden(replay), true);
	assert.ok(replay.some((item) => item.id === "dismiss"));
	const later = entry("ui2", "ask:queue-ui", { hidden: false });
	assert.equal(
		restoreQueueHidden(expandAskCheckpoint([checkpoint, later])),
		false
	);
	const next = snapshot([checkpoint, later]);
	assert.equal(restoreQueueHidden(expandAskCheckpoint([next])), false);
});

test("checkpoint keeps the last valid TUI draft even after a corrupt revision", () => {
	const validated = validateParams(params);
	assert.equal(validated.ok, true);
	if (!validated.ok) {
		return;
	}
	const draft = { state: validated.state, editorText: "unfinished input" };
	const queued = entry("queued", "ask:queued", {
		version: 1,
		requestId: "r",
		params,
		presentSingleAsMulti: false,
	});
	const saved = entry("saved", "ask:queue-draft", { requestId: "r", draft });
	const corrupt = entry("corrupt", "ask:queue-draft", {
		requestId: "r",
		draft: { editorText: "bad" },
	});
	const replay = expandAskCheckpoint([snapshot([queued, saved, corrupt])]);
	assert.deepEqual(restoreQueuedRequests(replay)[0].draft, draft);
	assert.ok(replay.some((item) => item.id === "saved"));
	assert.ok(!replay.some((item) => item.id === "corrupt"));
});

test("replay preserves surface order and delivered answers across repeated checkpoints", () => {
	const queued = entry("queued", "ask:queued", {
		version: 1,
		requestId: "r",
		toolCallId: "t",
		params,
		presentSingleAsMulti: false,
	});
	const foreground = {
		type: "message",
		id: "foreground",
		parentId: "queued",
		timestamp: "2026-01-01T00:00:01.000Z",
		message: { role: "assistant", content: [] },
	} as unknown as SessionEntry;
	const done = entry("done", "ask:queue-completed", {
		requestId: "r",
		error: "failure",
	});
	const delivery = {
		type: "custom_message",
		id: "delivery",
		parentId: "done",
		timestamp: "2026-01-01T00:00:02.000Z",
		customType: "ask:background-answer",
		content: "",
		display: false,
		details: { requestId: "r" },
	} as SessionEntry;
	const checkpoint = snapshot([queued, foreground, done, delivery]);
	const replay = expandAskCheckpoint([foreground, checkpoint]);
	assert.equal(restoreQueuedRequests(replay).length, 0);
	assert.ok(getDeliveredRequestIds(replay).has("r"));
	const second = snapshot([foreground, checkpoint]);
	assert.ok(
		getDeliveredRequestIds(expandAskCheckpoint([foreground, second])).has("r")
	);
});

test("checkpoint preserves pending form order around a retained foreground call", () => {
	const queued = entry("open-queue", "ask:queued", {
		version: 1,
		requestId: "open",
		params,
		presentSingleAsMulti: false,
	});
	const foreground = {
		type: "message",
		id: "pending-foreground",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					name: "ask_user",
					id: "pending-call",
					arguments: params,
				},
			],
		},
	} as unknown as SessionEntry;
	const irrelevant = Array.from(
		{ length: 20 },
		(_, i) =>
			({
				type: "message",
				id: `other-${i}`,
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: [] },
			}) as unknown as SessionEntry
	);
	const checkpoint = snapshot([...irrelevant, queued, foreground]);
	const state = (checkpoint as Extract<SessionEntry, { type: "custom" }>)
		.data as { state: { order: string[] } };
	assert.deepEqual(state.state.order, ["open-queue", "pending-foreground"]);
	const replay = expandAskCheckpoint([foreground, checkpoint]);
	assert.ok(
		replay.findIndex((e) => e.id === "open-queue") <
			replay.findIndex((e) => e.id === "pending-foreground")
	);
	const next = snapshot([foreground, checkpoint]);
	const twice = expandAskCheckpoint([foreground, next]);
	assert.ok(
		twice.findIndex((e) => e.id === "open-queue") <
			twice.findIndex((e) => e.id === "pending-foreground")
	);
});
test("checkpoint drops completed forms and obsolete payloads while retaining pending recovery", () => {
	const call = (id: string, callId: string) =>
		({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "toolCall", name: "ask_user", id: callId, arguments: params },
				],
			},
		}) as unknown as SessionEntry;
	const queued = entry("queued-done", "ask:queued", {
		version: 1,
		requestId: "done",
		toolCallId: "completed-call",
		params,
		presentSingleAsMulti: false,
	});
	const done = entry("completed", "ask:queue-completed", {
		requestId: "done",
		error: "finished",
	});
	const delivery = {
		type: "custom_message",
		id: "delivered",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: "ask:background-answer",
		content: "",
		display: false,
		details: { requestId: "done" },
	} as SessionEntry;
	const oldPayload = entry("old-payload", "ask:payload", {
		version: 1,
		source: "tool",
		sourceEntryId: "completed-call",
		timestamp: 1,
		params,
	});
	const loadedParams = {
		questions: [{ ...params.questions[0], prompt: "Loaded from context" }],
	};
	const pendingPayload = entry("pending-payload", "ask:payload", {
		version: 1,
		source: "tool",
		sourceEntryId: "pending-call",
		timestamp: 2,
		params: loadedParams,
	});
	const uiOld = entry("ui-old", "ask:queue-ui", { hidden: true });
	const uiNew = entry("ui-new", "ask:queue-ui", { hidden: false });
	const branch = [
		call("completed-assistant", "completed-call"),
		oldPayload,
		queued,
		done,
		delivery,
		uiOld,
		call("pending-assistant", "pending-call"),
		pendingPayload,
		uiNew,
	];
	const checkpoint = snapshot(branch);
	const data = (checkpoint as Extract<SessionEntry, { type: "custom" }>)
		.data as { state: { entries: SessionEntry[]; order: string[] } };
	assert.ok(
		!data.state.entries.some(
			(item) =>
				["completed", "old-payload", "ui-old"].includes(item.id) ||
				(item.id === "queued-done" &&
					item.type === "custom" &&
					item.customType === "ask:queued")
		)
	);
	assert.ok(data.state.entries.some((item) => item.id === "pending-payload"));
	const remaining = [branch[0], branch[6], checkpoint];
	const pendingCtx = {
		sessionManager: { getBranch: () => remaining },
	} as never;
	assert.equal(findPendingAskToolCall(pendingCtx)?.toolCallId, "pending-call");
	assert.equal(
		findPendingAskToolCall(pendingCtx)?.params.questions[0].prompt,
		"Loaded from context"
	);
	const completedOnly = {
		sessionManager: { getBranch: () => [branch[0], checkpoint] },
	} as never;
	assert.equal(findPendingAskToolCall(completedOnly), undefined);
	const replay = expandAskCheckpoint([branch[0], branch[6], checkpoint]);
	assert.equal(restoreQueuedRequests(replay).length, 0);
	assert.equal(restoreQueueHidden(replay), false);
	assert.ok(
		replay.some(
			(item) =>
				item.type === "custom" &&
				item.customType === "ask:pending-dismissed" &&
				(item.data as { toolCallId?: string }).toolCallId === "completed-call"
		)
	);
});
test("unknown or malformed checkpoints do not replace the branch", () => {
	const item = entry("visible", "ask:queue-ui", { hidden: true });
	const bad = entry("bad", "pi-compact:checkpoint", {
		version: 2,
		owner: "pi-agent-ask",
		state: { entries: [], delivered: [] },
	});
	assert.equal(restoreQueueHidden(expandAskCheckpoint([item, bad])), true);
});
