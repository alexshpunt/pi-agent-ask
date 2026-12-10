import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createInboxIntent,
	currentInboxOwner,
	findInboxIntent,
	inboxContextDirectory,
	recordInboxMessage,
	removeInboxIntent,
	sweepInboxCards,
} from "../src/inbox-registry.ts";

const MESSAGE_ID = "message_id";
const owner = { pid: 123, birth: "boot:1234" };
const otherOwner = { pid: 123, birth: "boot:9999" };
const input = {
	formId: "form",
	session: "session",
	owner,
	sendArgs: { body: ":::question\nQuestion?\n:::" },
};

async function isolated(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "ask-registry-"));
	try {
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("persists intent before sending and finds the same card after reload", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		assert.equal(typeof intent.sendArgs.idempotency_key, "string");
		assert.deepEqual(await findInboxIntent(dir, input), intent);
		await recordInboxMessage(dir, intent, "msg_123");
		assert.equal((await findInboxIntent(dir, input))?.messageId, "msg_123");
		assert.equal(
			await findInboxIntent(dir, { ...input, owner: otherOwner }),
			null
		);
		await removeInboxIntent(dir, intent);
		assert.equal(await findInboxIntent(dir, input), null);
	});
});

test("reopening a withdrawn form uses a new send key without changing reload identity", async () => {
	await isolated(async (dir) => {
		const first = await createInboxIntent(dir, input);
		assert.equal(
			(await createInboxIntent(dir, input)).sendArgs.idempotency_key,
			first.sendArgs.idempotency_key
		);
		await removeInboxIntent(dir, first);
		const reopened = await createInboxIntent(dir, input);
		assert.notEqual(
			reopened.sendArgs.idempotency_key,
			first.sendArgs.idempotency_key
		);
	});
});

test("dead owner with a lost send response is replayed idempotently and archived", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		const calls: Array<{ action: string; args: Record<string, unknown> }> = [];
		await sweepInboxCards(dir, {
			alive: async () => "dead",
			call: (_session, action, args) => {
				calls.push({ action, args });
				return Promise.resolve(
					action === "send_message" ? { [MESSAGE_ID]: "msg_123" } : {}
				);
			},
		});
		assert.deepEqual(calls, [
			{ action: "send_message", args: intent.sendArgs },
			{
				action: "resolve_message",
				args: { [MESSAGE_ID]: "msg_123", resolved: true },
			},
		]);
		assert.equal(await findInboxIntent(dir, input), null);
	});
});

test("live or unknown owners are never swept, including reload", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		await recordInboxMessage(dir, intent, "msg_123");
		for (const state of ["alive", "unknown"] as const) {
			await sweepInboxCards(dir, {
				alive: async () => state,
				call: () => Promise.reject(new Error("must not call")),
			});
			assert.equal((await findInboxIntent(dir, input))?.messageId, "msg_123");
		}
	});
});

test("simultaneous sweeps cannot remove a new process generation", async () => {
	await isolated(async (dir) => {
		const old = await createInboxIntent(dir, input);
		await recordInboxMessage(dir, old, "msg_old");
		const replacement = await createInboxIntent(dir, {
			...input,
			owner: otherOwner,
		});
		await recordInboxMessage(dir, replacement, "msg_new");
		const calls: string[] = [];
		const options = {
			alive: async (candidate: typeof owner) =>
				candidate.birth === owner.birth
					? ("dead" as const)
					: ("alive" as const),
			call: (
				_session: string,
				_action: string,
				args: Record<string, unknown>
			) => {
				calls.push(String(args.message_id));
				return Promise.resolve({});
			},
		};
		await Promise.all([
			sweepInboxCards(dir, options),
			sweepInboxCards(dir, options),
		]);
		assert.ok(calls.length >= 1);
		assert.ok(calls.every((id) => id === "msg_old"));
		assert.equal(
			(await findInboxIntent(dir, { ...input, owner: otherOwner }))?.messageId,
			"msg_new"
		);
	});
});

test("a failed archive preserves the intent for a later retry", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		await recordInboxMessage(dir, intent, "msg_123");
		await assert.rejects(
			sweepInboxCards(dir, {
				alive: async () => "dead",
				call: () => Promise.reject(new Error("offline")),
			})
		);
		assert.equal((await findInboxIntent(dir, input))?.messageId, "msg_123");
		await sweepInboxCards(dir, {
			alive: async () => "dead",
			call: () => Promise.resolve({}),
		});
		assert.equal(await findInboxIntent(dir, input), null);
	});
});

test("removes only the intent's owned context after archive", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		const owned = inboxContextDirectory(dir, input);
		await mkdir(owned, { recursive: true });
		await writeFile(join(owned, "context.txt"), "context");
		const unrelated = join(dir, "unrelated.txt");
		await writeFile(unrelated, "keep");
		await recordInboxMessage(dir, intent, "msg_123");
		await assert.rejects(
			sweepInboxCards(dir, {
				alive: async () => "dead",
				call: () => Promise.reject(new Error("offline")),
			})
		);
		assert.equal(await readFile(join(owned, "context.txt"), "utf8"), "context");
		await sweepInboxCards(dir, {
			alive: async () => "dead",
			call: () => Promise.resolve({}),
		});
		await assert.rejects(lstat(owned), { code: "ENOENT" });
		assert.equal(await readFile(unrelated, "utf8"), "keep");
	});
});

test("never follows a context-directory symlink during cleanup", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		const target = join(dir, "outside");
		await mkdir(target);
		await writeFile(join(target, "keep"), "safe");
		const context = inboxContextDirectory(dir, input);
		await mkdir(join(dir, "inbox", "pi-agent-ask-context"), {
			recursive: true,
		});
		await symlink(target, context);
		await assert.rejects(removeInboxIntent(dir, intent));
		assert.ok(await findInboxIntent(dir, input));
		assert.equal(await readFile(join(target, "keep"), "utf8"), "safe");
	});
});

test("real process identity protects a live owner and detects a reused PID", async (t) => {
	const live = await currentInboxOwner();
	if (!live) {
		t.skip("process identity unavailable on this platform");
		return;
	}
	await isolated(async (dir) => {
		const actual = { ...input, owner: live };
		const reused = {
			...input,
			owner: { ...live, birth: `${live.birth}-different` },
		};
		await recordInboxMessage(
			dir,
			await createInboxIntent(dir, actual),
			"msg_live"
		);
		await recordInboxMessage(
			dir,
			await createInboxIntent(dir, reused),
			"msg_reused"
		);
		const closed: string[] = [];
		await sweepInboxCards(dir, {
			call: (_session, _action, args) => {
				closed.push(String(args.message_id));
				return Promise.resolve({});
			},
		});
		assert.deepEqual(closed, ["msg_reused"]);
		assert.ok(await findInboxIntent(dir, actual));
		assert.equal(await findInboxIntent(dir, reused), null);
	});
});

test("a killed process is swept without relying on shutdown hooks", async () => {
	await isolated(async (dir) => {
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{ stdio: "ignore" }
		);
		await once(child, "spawn");
		const deadInput = {
			...input,
			owner: { pid: child.pid as number, birth: "a-dead-process" },
		};
		try {
			await recordInboxMessage(
				dir,
				await createInboxIntent(dir, deadInput),
				"msg_dead"
			);
			const exited = once(child, "exit");
			child.kill("SIGKILL");
			await exited;
			const closed: string[] = [];
			await sweepInboxCards(dir, {
				call: (_session, _action, args) => {
					closed.push(String(args.message_id));
					return Promise.resolve({});
				},
			});
			assert.deepEqual(closed, ["msg_dead"]);
			assert.equal(await findInboxIntent(dir, deadInput), null);
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill("SIGKILL");
			}
		}
	});
});

test("concurrent recovery replays the same key and remains retryable after failure", async () => {
	await isolated(async (dir) => {
		const intent = await createInboxIntent(dir, input);
		await assert.rejects(
			sweepInboxCards(dir, {
				alive: async () => "dead",
				call: () => Promise.reject(new Error("unavailable")),
			})
		);
		assert.ok(await findInboxIntent(dir, input));
		const keys: unknown[] = [];
		const options = {
			alive: async () => "dead" as const,
			call: (
				_session: string,
				action: string,
				args: Record<string, unknown>
			) => {
				if (action === "send_message") {
					keys.push(args.idempotency_key);
					return Promise.resolve({ [MESSAGE_ID]: "msg_one" });
				}
				return Promise.resolve({});
			},
		};
		await Promise.all([
			sweepInboxCards(dir, options),
			sweepInboxCards(dir, options),
		]);
		assert.ok(keys.length >= 1);
		assert.ok(keys.every((key) => key === intent.sendArgs.idempotency_key));
		assert.equal(await findInboxIntent(dir, input), null);
	});
});
