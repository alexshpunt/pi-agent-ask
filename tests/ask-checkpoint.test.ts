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
	restoreQueuedRequests,
	restoreQueueHidden,
} from "../src/background-ask-state.ts";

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
	assert.ok(
		replay.findIndex((e) => e.id === "queued") <
			replay.findIndex((e) => e.id === "foreground")
	);
	assert.equal(restoreQueuedRequests(replay)[0].delivered, true);
	const second = snapshot([foreground, checkpoint]);
	assert.equal(
		restoreQueuedRequests(expandAskCheckpoint([foreground, second]))[0]
			.delivered,
		true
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
