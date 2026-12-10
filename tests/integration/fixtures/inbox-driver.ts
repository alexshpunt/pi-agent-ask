import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	PI_ASK_STARTED_EVENT,
	type RemoteAskStartedEvent,
} from "../../../src/remote-ask.ts";

interface InboxChoice {
	description?: string | null;
	label: string;
	recommended?: boolean;
}
interface InboxQuestion {
	answer?: { selected?: string[] } | null;
	choices: InboxChoice[];
	context?: string | null;
	key: string;
	kind: string;
	prompt: string;
	revision: number;
	state?: string;
}
interface InboxMessage {
	id: string;
	questions?: InboxQuestion[];
}
interface InboxThread {
	messages: InboxMessage[];
	// biome-ignore lint/style/useNamingConvention: Inbox's wire field.
	resolved_at: string | null;
	subject: string;
	// biome-ignore lint/style/useNamingConvention: Inbox's wire field.
	thread_id: string;
}
interface Row {
	subject: string;
	// biome-ignore lint/style/useNamingConvention: Inbox's wire field.
	thread_id: string;
}
interface PrivateInbox {
	serverSession: string;
	url: string;
}

const pause = (ms = 50) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until<T>(
	label: string,
	fn: () => Promise<T | undefined>,
	timeout = 20_000
): Promise<T> {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const found = await fn();
		if (found !== undefined) {
			return found;
		}
		await pause();
	}
	throw new Error(`Timed out waiting for ${label}`);
}

/** This endpoint is used as the person's Inbox window, never as the production transport. */
export async function privateInbox(): Promise<PrivateInbox> {
	const data = process.env.PLANNOTATOR_DATA_DIR;
	assert(
		data && data === process.env.ASK_INBOX_TEST_DIR && data.startsWith("/tmp/"),
		"Refuse to address an Inbox outside this test's private directory"
	);
	const record = JSON.parse(
		await readFile(join(data, "inbox", "inbox.json"), "utf8")
	) as { port: number; serverSession: string };
	assert(Number.isInteger(record.port) && record.port > 0);
	assert(record.serverSession);
	return {
		url: `http://127.0.0.1:${record.port}`,
		serverSession: record.serverSession,
	};
}

export async function get<T>(server: PrivateInbox, path: string): Promise<T> {
	const response = await fetch(`${server.url}${path}`);
	assert.equal(response.ok, true, `Inbox GET ${path}: ${response.status}`);
	return (await response.json()) as T;
}

export async function post<T>(
	server: PrivateInbox,
	path: string,
	body: Record<string, unknown>
): Promise<T> {
	const response = await fetch(`${server.url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: server.url },
		body: JSON.stringify({ serverSession: server.serverSession, ...body }),
	});
	const text = await response.text();
	assert.equal(
		response.ok,
		true,
		`Inbox POST ${path}: ${response.status} ${text}`
	);
	return JSON.parse(text) as T;
}

export async function openThread(
	server: PrivateInbox,
	title: string
): Promise<InboxThread> {
	return await until(`Inbox card ${title}`, async () => {
		const listing = await get<{ sections: { threads: Row[] }[] }>(
			server,
			"/api/inbox/threads?archived=exclude"
		);
		const rows = listing.sections
			.flatMap((section) => section.threads)
			.filter((row) => row.subject === title);
		assert(rows.length <= 1, `Duplicate cards for ${title}`);
		if (!rows.length) {
			return;
		}
		const thread = (
			await get<{ thread: InboxThread }>(
				server,
				`/api/inbox/threads/${rows[0].thread_id}`
			)
		).thread;
		if (title !== "reload-draft") {
			const question = thread.messages.find(
				(message) => message.questions?.length
			)?.questions?.[0];
			assert(question, `No question in ${title}`);
			assert.equal(question.prompt, `Choose ${title}?`);
			assert.equal(question.kind, "single");
			assert(
				question.context === `Context for ${title}.` ||
					question.context?.startsWith(`Context for ${title}.\n\nStopped: `)
			);
			assert.deepEqual(
				question.choices.map((choice) => choice.label),
				["Terminal option", "Inbox option"]
			);
			assert.equal(
				question.choices[1].description,
				"Selected through the Inbox"
			);
			assert.equal(question.choices[1].recommended, true);
		}
		return thread;
	});
}

export async function archived(
	server: PrivateInbox,
	id: string
): Promise<void> {
	await until(`archival of ${id}`, async () => {
		const thread = (
			await get<{ thread: InboxThread }>(server, `/api/inbox/threads/${id}`)
		).thread;
		return thread.resolved_at ? true : undefined;
	});
}

export async function answer(
	server: PrivateInbox,
	thread: InboxThread,
	text: string
): Promise<void> {
	const message = thread.messages.find((item) => item.questions?.length);
	assert(message?.questions?.length, "Card has no question records");
	const questions = message.questions.map((question) => {
		const choice = question.choices.at(-1);
		assert(choice, "Inbox question has no choices");
		return {
			key: question.key,
			revision: question.revision,
			answer: {
				v: 1,
				key: question.key,
				kind: question.kind,
				prompt: question.prompt,
				selected: [choice.label],
				note: `note ${text}`,
			},
		};
	});
	const picked = await post<{ questions: InboxQuestion[] }>(
		server,
		`/api/inbox/messages/${message.id}/picks`,
		{ questions }
	);
	const revisions = picked.questions
		.filter((question) => questions.some((item) => item.key === question.key))
		.map((question) => ({ key: question.key, revision: question.revision }));
	assert.equal(revisions.length, questions.length);
	await post(server, `/api/inbox/messages/${message.id}/reply`, {
		...Object.fromEntries([["idempotency_key", `test-${message.id}`]]),
		questions: revisions,
		words: `comment ${text}`,
	});
}

async function driveTerminal(
	component: { handleInput?(data: string): void },
	mode: string,
	title: string,
	cards: Map<string, string>
): Promise<void> {
	let competing: Promise<void> | undefined;
	if (mode === "disabled") {
		await pause(4000);
	} else {
		const server = await privateInbox();
		const thread = await openThread(server, title);
		cards.set(title, thread.thread_id);
		if (mode === "race") {
			competing = answer(server, thread, title).catch(() => undefined);
		}
	}
	component.handleInput?.("1");
	component.handleInput?.("\r");
	await competing;
}

// biome-ignore lint/style/noDefaultExport: Pi loads this fixture as an extension.
export default function inboxDriver(pi: ExtensionAPI): void {
	const mode = process.env.ASK_INBOX_TEST_MODE;
	const cards = new Map<string, string>();
	let failure: string | undefined;
	let currentTitle = "";
	pi.on("tool_call", (event) => {
		if (event.toolName === "ask_user") {
			currentTitle = String(event.input.title ?? "");
		}
	});
	pi.events.on(PI_ASK_STARTED_EVENT, (value) => {
		const flow = value as RemoteAskStartedEvent;
		if (mode !== "inbox" || !flow.title) {
			return;
		}
		const title = flow.title;
		(async () => {
			const server = await privateInbox();
			const thread = await openThread(server, title);
			cards.set(title, thread.thread_id);
			await answer(server, thread, title);
		})().catch(async (error) => {
			failure = String(error);
			const directory = process.env.ASK_INBOX_TEST_DIR;
			if (directory?.startsWith("/tmp/")) {
				await writeFile(join(directory, "driver-error.txt"), failure);
			}
			// End the fixture rather than hanging the Pi process; the test asserts the real answer.
			pi.events.emit("pi-agent-ask:submit", {
				version: 1,
				flowId: flow.flowId,
				requestId: "fixture-error",
				response: { kind: "cancel" },
			});
		});
	});
	pi.on("session_start", (_event, ctx) => {
		const custom = ctx.ui.custom.bind(ctx.ui);
		ctx.ui.custom = (factory, options) =>
			custom(async (...args) => {
				const component = await factory(...args);
				const title = currentTitle;
				if (mode === "terminal" || mode === "disabled" || mode === "race") {
					driveTerminal(component, mode, title, cards).catch((error) => {
						failure = String(error);
						component.handleInput?.("\u0003");
					});
				}
				return component;
			}, options);
	});
	pi.on("session_shutdown", async (event) => {
		const directory = process.env.ASK_INBOX_TEST_DIR;
		if (directory?.startsWith("/tmp/")) {
			await writeFile(
				join(directory, "shutdown-evidence.json"),
				JSON.stringify({ reason: event.reason })
			);
		}
	});
	pi.registerTool({
		name: "inbox_probe",
		label: "Inbox test probe",
		description: "Drive only the isolated test Inbox and inspect its cards.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("archive"),
				Type.Literal("answer-queued"),
				Type.Literal("empty"),
				Type.Literal("observe"),
				Type.Literal("kill"),
				Type.Literal("quit"),
				Type.Literal("signal"),
				Type.Literal("dead-swept"),
			]),
			first: Type.Optional(Type.String()),
			second: Type.Optional(Type.String()),
		}),
		// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Each branch is a separate deterministic fixture action.
		async execute(_id, args, _signal, _update, ctx) {
			assert.equal(failure, undefined, failure);
			const server = await privateInbox();
			if (args.action === "quit" || args.action === "signal") {
				assert(args.first);
				const thread = await openThread(server, args.first);
				const directory = process.env.ASK_INBOX_TEST_DIR;
				assert(directory?.startsWith("/tmp/"));
				await writeFile(
					join(String(directory), "quit-card.json"),
					JSON.stringify({ thread: thread.thread_id, signaledAt: Date.now() })
				);
				if (args.action === "signal") {
					// The harness must wait for process exit rather than its settled-trace
					// shortcut, which closes the PTY while shutdown handlers are running.
					process.kill(process.pid, "SIGTERM");
					await new Promise<void>((resolve) => {
						if (_signal?.aborted) {
							resolve();
							return;
						}
						_signal?.addEventListener("abort", () => resolve(), { once: true });
						setTimeout(resolve, 3000).unref();
					});
				}
				ctx.shutdown();
			}
			if (args.action === "kill") {
				assert(args.first);
				const thread = await openThread(server, args.first);
				const directory = process.env.ASK_INBOX_TEST_DIR;
				assert(directory?.startsWith("/tmp/"));
				await writeFile(
					join(String(directory), "kill-card.json"),
					JSON.stringify({ thread: thread.thread_id })
				);
				process.kill(process.pid, "SIGKILL");
				throw new Error("SIGKILL returned without terminating test Pi");
			}
			if (args.action === "dead-swept") {
				const directory = process.env.ASK_INBOX_TEST_DIR;
				assert(directory?.startsWith("/tmp/"));
				const saved = JSON.parse(
					await readFile(join(String(directory), "kill-card.json"), "utf8")
				) as { thread: string };
				const started = Date.now();
				await archived(server, saved.thread);
				const elapsedMs = Date.now() - started;
				assert(elapsedMs < 15_000, `Dead card took ${elapsedMs}ms to archive`);
				return {
					content: [{ type: "text" as const, text: "Dead card archived." }],
					details: {
						open: 0,
						cards: {},
						failure: null,
						elapsedMs,
						thread: saved.thread,
					},
				};
			}
			if (args.action === "observe") {
				assert(args.first);
				const thread = await openThread(server, args.first);
				cards.set(args.first, thread.thread_id);
			}
			if (args.action === "answer-queued") {
				assert(args.first && args.second);
				const second = await openThread(server, args.second);
				const first = await openThread(server, args.first);
				assert.notEqual(first.thread_id, second.thread_id);
				cards.set(args.first, first.thread_id);
				cards.set(args.second, second.thread_id);
				await answer(server, second, args.second);
				await archived(server, second.thread_id);
				await answer(server, first, args.first);
				await archived(server, first.thread_id);
			}
			if (args.action === "archive") {
				assert(args.first);
				const id = cards.get(args.first);
				assert(id, `No observed card for ${args.first}`);
				await archived(server, id);
			}
			const listing = await get<{ sections: { threads: Row[] }[] }>(
				server,
				"/api/inbox/threads?archived=exclude"
			);
			const open = listing.sections.flatMap(
				(section) => section.threads
			).length;
			const details = {
				open,
				cards: Object.fromEntries(cards),
				failure: failure ?? null,
				elapsedMs: 0,
				thread: "",
			};
			return {
				content: [{ type: "text", text: JSON.stringify(details) }],
				details,
			};
		},
	});
}
