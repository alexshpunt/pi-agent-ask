import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectExternalAskUi,
	runExternalAskFlow,
} from "../../src/external-ui.ts";
import { AskGuiBridge } from "../../src/gui-bridge.ts";
import { createRemoteAskRuntime } from "../../src/remote-ask.ts";
import { createInitialState } from "../../src/state/create.ts";

/**
 * The GUI bridge's test rig: the broker's end reduced to what the bridge needs (accept, check hello, record, request), a
 * bridge on an in-memory event bus and a helper that opens one real external ask flow.
 */
// biome-ignore lint/suspicious/noExplicitAny: records are free-form JSON that the tests probe field by field
export type Json = Record<string, any>;

export function eventBus() {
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
export class FakeHub {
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
				if (greeted) {
					this.record(record);
				} else if (this.greet(socket, record)) {
					greeted = true;
				} else {
					return;
				}
				for (const wake of this.waiters.splice(0)) {
					wake();
				}
			}
		});
		socket.on("error", () => socket.destroy());
	}

	/** The first record must be a hello with the token; anything else ends the connection. */
	private greet(socket: Socket, record: Json): boolean {
		if (record.type !== "hello" || record.token !== this.token) {
			socket.destroy();
			return false;
		}
		this.socket = socket;
		this.hellos++;
		return true;
	}

	/** A reply to one of this hub's requests, or a record the bridge announces. */
	private record(record: Json): void {
		if (typeof record.requestId === "string") {
			this.replies.set(record.requestId, record);
		} else {
			this.records.push(record);
		}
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

export async function setup(
	sessionId: string | null = "session-1",
	readClipboard?: () => Promise<{
		data: string;
		id: string;
		mimeType: string;
	} | null>
) {
	const hub = await FakeHub.start();
	const bus = eventBus();
	const runtime = createRemoteAskRuntime(bus as never);
	const bridge = new AskGuiBridge(
		{ path: hub.path, token: hub.token, bridgeId: "bridge" },
		bus as never,
		() => sessionId,
		readClipboard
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

export const questions = [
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

export function open(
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
