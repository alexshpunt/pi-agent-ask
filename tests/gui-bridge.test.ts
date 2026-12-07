import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ASK_BRIDGE_LIMITS,
	AskGuiBridge,
	readAskBridgeEndpoint,
} from "../src/gui-bridge.ts";
import {
	connectExternalAskUi,
	runExternalAskFlow,
} from "../src/external-ui.ts";
import {
	applyRemoteAskResponse,
	createRemoteAskRuntime,
	REMOTE_ASK_LIMITS,
} from "../src/remote-ask.ts";
import { createInitialState } from "../src/state/create.ts";

type Json = Record<string, any>;

function eventBus() {
	const emitter = new EventEmitter();
	return {
		emit: (channel: string, data: unknown) => emitter.emit(channel, data),
		on(channel: string, handler: (data: unknown) => void) {
			emitter.on(channel, handler);
			return () => emitter.off(channel, handler);
		},
	};
}

/** The broker's end, reduced to what the bridge needs: accept, check hello, record, request. */
class FakeHub {
	readonly records: Json[] = [];
	socket: Socket | undefined;
	hellos = 0;
	private requests = 0;
	private readonly waiters: Array<() => void> = [];
	private readonly replies = new Map<string, Json>();
	readonly server: Server;
	readonly path: string;
	readonly token: string;
	private constructor(server: Server, path: string, token: string) {
		this.server = server;
		this.path = path;
		this.token = token;
	}

	static async start(): Promise<FakeHub> {
		const dir = await mkdtemp(join(tmpdir(), "ask-bridge-"));
		const path = join(dir, "a");
		let hub: FakeHub | undefined;
		const server = createServer((socket) => hub?.accept(socket));
		await new Promise<void>((resolve) => server.listen(path, resolve));
		hub = new FakeHub(server, path, "t".repeat(32));
		return hub;
	}

	private accept(socket: Socket): void {
		socket.setEncoding("utf8");
		let pending = "";
		let greeted = false;
		socket.on("data", (text: string) => {
			pending += text;
			for (
				let end = pending.indexOf("\n");
				end >= 0;
				end = pending.indexOf("\n")
			) {
				const record = JSON.parse(pending.slice(0, end)) as Json;
				pending = pending.slice(end + 1);
				if (!greeted) {
					if (record.type !== "hello" || record.token !== this.token) {
						socket.destroy();
						return;
					}
					greeted = true;
					this.socket = socket;
					this.hellos++;
				} else if (typeof record.requestId === "string") {
					this.replies.set(record.requestId, record);
				} else {
					this.records.push(record);
				}
				for (const wake of this.waiters.splice(0)) {
					wake();
				}
			}
		});
		socket.on("error", () => socket.destroy());
	}

	async until(predicate: () => boolean, label = "condition"): Promise<void> {
		const deadline = Date.now() + 5000;
		while (!predicate()) {
			if (Date.now() > deadline) {
				throw new Error(`Timed out waiting for ${label}`);
			}
			await new Promise<void>((resolve) => {
				this.waiters.push(resolve);
				setTimeout(resolve, 20);
			});
		}
	}

	async request(op: string, fields: Json): Promise<Json> {
		const requestId = `r${++this.requests}`;
		this.socket?.write(
			`${JSON.stringify({ v: 1, requestId, op, ...fields })}\n`
		);
		await this.until(() => this.replies.has(requestId), `reply to ${op}`);
		return this.replies.get(requestId) as Json;
	}

	last(type: string): Json | undefined {
		return this.records.filter((record) => record.type === type).at(-1);
	}

	async close(): Promise<void> {
		this.socket?.destroy();
		this.server.close();
		await rm(join(this.path, ".."), { recursive: true, force: true });
	}
}

async function setup(sessionId: string | null = "session-1") {
	const hub = await FakeHub.start();
	const bus = eventBus();
	const runtime = createRemoteAskRuntime(bus as never);
	const bridge = new AskGuiBridge(
		{ path: hub.path, token: hub.token, bridgeId: "bridge" },
		bus as never,
		() => sessionId
	);
	await hub.until(
		() => hub.last("snapshot") !== undefined,
		"the first snapshot"
	);
	return {
		hub,
		bus,
		runtime,
		bridge,
		async stop() {
			bridge.dispose();
			runtime.disposeAll();
			await hub.close();
		},
	};
}

const questions = [
	{
		id: "color",
		prompt: "Pick",
		options: [
			{ value: "blue", label: "Blue" },
			{ value: "red", label: "Red" },
		],
	},
	{ id: "size", prompt: "Size?", options: [{ value: "s", label: "S" }] },
];

function open(
	ctx: Awaited<ReturnType<typeof setup>>,
	toolCallId = "call",
	params: Json = { questions }
) {
	const provider = connectExternalAskUi(ctx.bus, "rpc", toolCallId);
	assert(provider, "the bridge offers its provider while connected");
	const result = runExternalAskFlow({
		provider,
		runtime: ctx.runtime,
		state: createInitialState(params as never),
		toolCallId,
	});
	return result;
}

test("the endpoint is read once, removed from the environment and kept for a reload", () => {
	process.env.PI_AGENT_ASK_BRIDGE = "/tmp/x";
	process.env.PI_AGENT_ASK_BRIDGE_TOKEN = "abc";
	const first = readAskBridgeEndpoint();
	assert.equal(first?.path, "/tmp/x");
	assert.equal(process.env.PI_AGENT_ASK_BRIDGE, undefined);
	assert.equal(process.env.PI_AGENT_ASK_BRIDGE_TOKEN, undefined);
	assert.equal(readAskBridgeEndpoint(), first);
	Reflect.deleteProperty(
		globalThis,
		Symbol.for("pi-agent-ask.gui-bridge.endpoint")
	);
});

test("hello carries the token, a snapshot follows with epoch, seq 0 and the session", async () => {
	const ctx = await setup();
	const snapshot = ctx.hub.last("snapshot") as Json;
	assert.equal(snapshot.seq, 0);
	assert.match(snapshot.epoch, /^bridge\.1$/);
	assert.equal(snapshot.session, "session-1");
	assert.deepEqual(snapshot.flows, []);
	await ctx.stop();
});

test("no provider is offered without a connection: the agent gets the honest answer", async () => {
	const ctx = await setup();
	ctx.hub.socket?.destroy();
	await ctx.hub.until(() => !ctx.bridge.connected, "the loss");
	assert.equal(connectExternalAskUi(ctx.bus, "rpc", "late"), undefined);
	await ctx.stop();
});

test("a foreground ask is a flow record; submit answers it exactly once and closes it", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	const flow = ctx.hub.last("flow") as Json;
	assert.equal(flow.seq, 1);
	assert.equal(flow.flow.revision, 1);
	assert.equal(flow.flow.questions.length, 2);
	const reply = await ctx.hub.request("submit", {
		flowId: flow.flow.flowId,
		opId: "op-1",
		response: {
			kind: "answer",
			answers: { color: { values: ["blue"] }, size: { values: ["s"] } },
		},
	});
	assert.equal(reply.ok, true);
	const result = await pending;
	assert.deepEqual(result.answers.color.values, ["blue"]);
	const closed = ctx.hub.last("closed") as Json;
	assert.equal(closed.outcome, "answered");
	assert.equal(closed.opId, "op-1");
	assert.equal(closed.seq, 2);
	// The lost acknowledgment: the same operation again is a duplicate, never a second answer.
	const again = await ctx.hub.request("submit", {
		flowId: flow.flow.flowId,
		opId: "op-1",
		response: { kind: "cancel" },
	});
	assert.equal(again.ok, true);
	assert.equal(again.result.duplicate, true);
	assert.equal(again.result.outcome, "answered");
	// Another operation on a closed flow is refused with the authoritative outcome.
	const other = await ctx.hub.request("cancel", {
		flowId: flow.flow.flowId,
		opId: "op-2",
	});
	assert.equal(other.ok, false);
	assert.equal(other.error.code, "closed");
	assert.equal(other.error.outcome, "answered");
	const state = await ctx.hub.request("state", { flowId: flow.flow.flowId });
	assert.deepEqual(state.result, {
		status: "closed",
		outcome: "answered",
		opId: "op-1",
	});
	assert.equal(
		(await ctx.hub.request("state", { flowId: "nope" })).result.status,
		"unknown"
	);
	await ctx.stop();
});

test("an invalid submit leaves the flow open and is answered the same way when repeated", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const bad = { kind: "answer", answers: { color: { values: ["green"] } } };
	const first = await ctx.hub.request("submit", {
		flowId,
		opId: "bad",
		response: bad,
	});
	assert.equal(first.error.code, "invalid_answer");
	assert.equal(
		(await ctx.hub.request("submit", { flowId, opId: "bad", response: bad }))
			.error.code,
		"invalid_answer"
	);
	assert.equal(
		(await ctx.hub.request("state", { flowId })).result.status,
		"open"
	);
	await ctx.hub.request("cancel", { flowId, opId: "c", comment: "no thanks" });
	const result = await pending;
	assert.equal(result.cancelled, true);
	assert.equal(result.comment, "no thanks");
	await ctx.stop();
});

test("drafts are revisioned: a stale base is a conflict, a newer one is acknowledged and broadcast", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const ok = await ctx.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: { tab: 1 },
	});
	assert.deepEqual(ok.result, { revision: 2 });
	assert.equal((ctx.hub.last("flow") as Json).flow.revision, 2);
	assert.deepEqual((ctx.hub.last("flow") as Json).flow.draft, { tab: 1 });
	// The same operation again gives the same reply and does not bump the revision.
	assert.deepEqual(
		(
			await ctx.hub.request("draft", {
				flowId,
				opId: "d1",
				baseRevision: 1,
				draft: { tab: 1 },
			})
		).result,
		{ revision: 2 }
	);
	const stale = await ctx.hub.request("draft", {
		flowId,
		opId: "d2",
		baseRevision: 1,
		draft: { tab: 9 },
	});
	assert.equal(stale.error.code, "conflict");
	assert.equal(stale.error.revision, 2);
	assert.deepEqual(stale.error.draft, { tab: 1 });
	const big = await ctx.hub.request("draft", {
		flowId,
		opId: "d3",
		baseRevision: 2,
		draft: { text: "x".repeat(ASK_BRIDGE_LIMITS.draft) },
	});
	assert.equal(big.error.code, "too-large");
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

test("a long context is clipped inline and read back exactly in pages, without splitting a pair", async () => {
	const ctx = await setup();
	const context = `${"é𝄞x".repeat(40_000)}end`;
	const pending = open(ctx, "ctx", {
		questions: [{ ...questions[0], context }],
	});
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flow } = ctx.hub.last("flow") as Json;
	const inline = flow.questions[0];
	assert.equal(inline.contextClipped, true);
	assert.equal(inline.contextLength, context.length);
	assert(inline.context.length <= ASK_BRIDGE_LIMITS.inlineContext);
	const pages: string[] = [];
	let offset = 0;
	while (offset < context.length) {
		const page = await ctx.hub.request("context", {
			flowId: flow.flowId,
			questionId: "color",
			offset,
			limit: 10_001,
		});
		assert.equal(page.ok, true);
		assert(page.result.text.length <= ASK_BRIDGE_LIMITS.contextPage);
		assert.equal(page.result.from, offset);
		pages.push(page.result.text);
		offset = page.result.to;
	}
	assert.equal(pages.join(""), context);
	assert(
		(ctx.hub.last("flow") as Json).flow.questions[0].context.length <=
			ASK_BRIDGE_LIMITS.inlineContext
	);
	await ctx.hub.request("cancel", { flowId: flow.flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

test("after a reconnect the open flow comes back in a new epoch with its revision and draft", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	await ctx.hub.request("draft", {
		flowId,
		opId: "d1",
		baseRevision: 1,
		draft: { tab: 2 },
	});
	const hellos = ctx.hub.hellos;
	ctx.hub.socket?.destroy();
	await ctx.hub.until(
		() =>
			ctx.hub.hellos === hellos + 1 &&
			(ctx.hub.last("snapshot") as Json).epoch === "bridge.2",
		"the reconnect"
	);
	const snapshot = ctx.hub.last("snapshot") as Json;
	assert.equal(snapshot.flows.length, 1);
	assert.equal(snapshot.flows[0].revision, 2);
	assert.deepEqual(snapshot.flows[0].draft, { tab: 2 });
	const reply = await ctx.hub.request("submit", {
		flowId,
		opId: "s1",
		response: { kind: "answer", answers: { color: { values: ["red"] } } },
	});
	assert.equal(reply.ok, true);
	assert.deepEqual((await pending).answers.color.values, ["red"]);
	await ctx.stop();
});

test("skips, the submit comment and images reach the real result, in the original order", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const png = Buffer.from("not really a png").toString("base64");
	const reply = await ctx.hub.request("submit", {
		flowId,
		opId: "s",
		response: {
			kind: "answer",
			skipped: ["color"],
			comment: "looks fine",
			answers: {
				size: {
					values: [],
					customImages: [{ id: "i1", mimeType: "image/png", data: png }],
					noteImages: [{ id: "i2", mimeType: "image/png", data: png }],
					note: "see image",
				},
			},
		},
	});
	assert.equal(reply.ok, true);
	const result = await pending;
	assert.deepEqual(result.skippedQuestionIds, ["color"]);
	assert.deepEqual(
		result.questions.map((question) => question.id),
		["color", "size"]
	);
	assert.equal(result.comment, "looks fine");
	assert.equal(result.answers.size.customImages?.[0].data, png);
	assert.equal(result.answers.size.noteImages?.[0].id, "i2");
	assert.equal(result.answers.size.note, "see image");
	assert.equal(result.answers.color, undefined);
	await ctx.stop();
});

test("invalid extended answers are refused: image type, size, count, skip and answer together", async () => {
	const ctx = await setup();
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined);
	const { flowId } = (ctx.hub.last("flow") as Json).flow;
	const png = Buffer.from("x").toString("base64");
	const image = { id: "i", mimeType: "image/png", data: png };
	const cases: Array<[string, Json]> = [
		[
			"mime",
			{
				answers: {
					size: { customImages: [{ ...image, mimeType: "text/html" }] },
				},
			},
		],
		[
			"base64",
			{ answers: { size: { customImages: [{ ...image, data: "***" }] } } },
		],
		[
			"count",
			{
				answers: {
					size: {
						noteImages: Array.from(
							{ length: REMOTE_ASK_LIMITS.imagesPerEditor + 1 },
							() => image
						),
					},
				},
			},
		],
		[
			"skip and answer",
			{ skipped: ["color"], answers: { color: { values: ["blue"] } } },
		],
		["unknown skip", { skipped: ["nope"], answers: {} }],
		[
			"text length",
			{
				answers: {
					size: { note: "x".repeat(REMOTE_ASK_LIMITS.textLength + 1) },
				},
			},
		],
		["comment type", { comment: 5, answers: {} }],
	];
	for (const [name, response] of cases) {
		const reply = await ctx.hub.request("submit", {
			flowId,
			opId: `bad-${name}`,
			response: { kind: "answer", ...response },
		});
		assert.equal(reply.error?.code, "invalid_answer", name);
	}
	assert.equal(
		(await ctx.hub.request("state", { flowId })).result.status,
		"open"
	);
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

test("a request limit and bad operations never break the connection", async () => {
	const ctx = await setup();
	assert.equal((await ctx.hub.request("nope", {})).error.code, "bad-request");
	assert.equal(
		(await ctx.hub.request("submit", { flowId: "x" })).error.code,
		"bad-request"
	);
	assert.equal((await ctx.hub.request("state", { flowId: "x" })).ok, true);
	assert.equal(ctx.bridge.connected, true);
	await ctx.stop();
});
test("image size limits are enforced by the shared validation (a record is far smaller than an image)", () => {
	const state = createInitialState({ questions } as never);
	const big = Buffer.alloc(REMOTE_ASK_LIMITS.imageBytes + 3).toString("base64");
	const one = { id: "i", mimeType: "image/png", data: big };
	assert.equal(
		applyRemoteAskResponse(state, {
			kind: "answer",
			answers: { size: { noteImages: [one] } },
		}).ok,
		false
	);
	const fits = Buffer.alloc(REMOTE_ASK_LIMITS.imageBytes).toString("base64");
	const images = Array.from({ length: 4 }, (_, i) => ({
		id: `i${i}`,
		mimeType: "image/png",
		data: fits,
	}));
	const answers = {
		color: { noteImages: images.slice(0, 2) },
		size: { noteImages: images.slice(2, 4), customImages: [images[0]] },
	};
	assert.equal(
		applyRemoteAskResponse(state, { kind: "answer", answers }).ok,
		false
	);
});
