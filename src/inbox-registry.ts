import { createHash, randomUUID } from "node:crypto";
import {
	link,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { inboxCall } from "./inbox-client.ts";

const MESSAGE_ID = "message_id";
const IDEMPOTENCY_KEY = "idempotency_key";
const ID_PATTERN = /^[a-f0-9]{64}$/;
const FILE_PATTERN = /^[a-f0-9]{64}\.json$/;
const SPACE_PATTERN = /\s+/;
const TICK_PATTERN = /^\d+$/;

/** A PID is not an identity: birth includes the boot ID and Linux start tick. */
export interface InboxOwner {
	birth: string;
	pid: number;
}

/** An immutable send intent. The message ID is stored separately after send. */
export interface InboxIntent {
	formId: string;
	id: string;
	messageId?: string;
	owner: InboxOwner;
	sendArgs: Record<string, unknown>;
	session: string;
	version: 1;
}

export interface InboxIntentInput {
	formId: string;
	owner: InboxOwner;
	sendArgs: Record<string, unknown>;
	session: string;
}

export type InboxOwnerState = "alive" | "dead" | "unknown";
type InboxCall = typeof inboxCall;
export interface InboxSweepOptions {
	alive?: (owner: InboxOwner) => Promise<InboxOwnerState>;
	call?: InboxCall;
}

function directory(dataDir: string): string {
	return join(dataDir, "inbox", "pi-agent-ask");
}

function entryPath(dataDir: string, id: string): string {
	if (!ID_PATTERN.test(id)) {
		throw new Error("Invalid Inbox intent ID");
	}
	return join(directory(dataDir), `${id}.json`);
}

function messagePath(dataDir: string, id: string): string {
	return `${entryPath(dataDir, id)}.message`;
}

function intentId(
	input: Pick<InboxIntentInput, "formId" | "session" | "owner">
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				input.session,
				input.formId,
				input.owner.pid,
				input.owner.birth,
			])
		)
		.digest("hex");
}

/** The exclusively owned context directory for one process generation and form. */
export function inboxContextDirectory(
	dataDir: string,
	input: Pick<InboxIntentInput, "formId" | "session" | "owner">
): string {
	return join(dataDir, "inbox", "pi-agent-ask-context", intentId(input));
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function birthOf(pid: number): Promise<string | null> {
	try {
		const [boot, stat] = await Promise.all([
			readFile("/proc/sys/kernel/random/boot_id", "utf8"),
			readFile(`/proc/${pid}/stat`, "utf8"),
		]);
		const end = stat.lastIndexOf(")");
		const tick =
			end >= 0 ? stat.slice(end + 2).split(SPACE_PATTERN)[19] : undefined;
		if (!(boot.trim() && tick && TICK_PATTERN.test(tick))) {
			return null;
		}
		return `${boot.trim()}:${tick}`;
	} catch {
		return null;
	}
}

/** Returns null where process identity cannot be proved; in that case do not mirror. */
export async function currentInboxOwner(): Promise<InboxOwner | null> {
	const birth = await birthOf(process.pid);
	return birth ? { pid: process.pid, birth } : null;
}

async function ownerState(owner: InboxOwner): Promise<InboxOwnerState> {
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		return errorCode(error) === "ESRCH" ? "dead" : "unknown";
	}
	const current = await birthOf(owner.pid);
	if (current === null) {
		return "unknown";
	}
	return current === owner.birth ? "alive" : "dead";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseIntent(value: unknown): InboxIntent | null {
	if (!(isRecord(value) && isRecord(value.owner) && isRecord(value.sendArgs))) {
		return null;
	}
	const { id, formId, session, owner, sendArgs } = value;
	if (
		value.version !== 1 ||
		typeof id !== "string" ||
		typeof formId !== "string" ||
		!formId ||
		typeof session !== "string" ||
		!session ||
		typeof owner.pid !== "number" ||
		!Number.isSafeInteger(owner.pid) ||
		owner.pid <= 0 ||
		typeof owner.birth !== "string" ||
		!owner.birth
	) {
		return null;
	}
	const typedOwner: InboxOwner = { pid: owner.pid, birth: owner.birth };
	if (
		id !== intentId({ formId, session, owner: typedOwner }) ||
		typeof sendArgs.idempotency_key !== "string" ||
		!sendArgs.idempotency_key.startsWith("pi-agent-ask-")
	) {
		return null;
	}
	return { version: 1, id, formId, session, owner: typedOwner, sendArgs };
}

async function readIntent(
	dataDir: string,
	id: string
): Promise<InboxIntent | null> {
	let intent: InboxIntent | null;
	try {
		intent = parseIntent(
			JSON.parse(await readFile(entryPath(dataDir, id), "utf8"))
		);
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return null;
		}
		throw error;
	}
	if (!intent || intent.id !== id) {
		throw new Error(`Invalid Inbox intent ${id}`);
	}
	try {
		const messageId: unknown = JSON.parse(
			await readFile(messagePath(dataDir, id), "utf8")
		);
		if (typeof messageId !== "string" || !messageId) {
			throw new Error(`Invalid Inbox message ID for ${id}`);
		}
		return { ...intent, messageId };
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return intent;
		}
		throw error;
	}
}

/** Persist before sending. Existing same-process intents win, preserving their draft across reload. */
export async function createInboxIntent(
	dataDir: string,
	input: InboxIntentInput
): Promise<InboxIntent> {
	if (
		!(
			input.formId &&
			input.session &&
			input.owner.birth &&
			Number.isSafeInteger(input.owner.pid) &&
			input.owner.pid > 0
		)
	) {
		throw new Error("Invalid Inbox intent identity");
	}
	const id = intentId(input);
	const intent: InboxIntent = {
		version: 1,
		id,
		formId: input.formId,
		session: input.session,
		owner: input.owner,
		sendArgs: {
			...input.sendArgs,
			[IDEMPOTENCY_KEY]: `pi-agent-ask-${randomUUID()}`,
		},
	};
	await mkdir(directory(dataDir), { recursive: true, mode: 0o700 });
	const target = entryPath(dataDir, id);
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(intent), {
			mode: 0o600,
			flag: "wx",
		});
		try {
			await link(temporary, target);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") {
				throw error;
			}
		}
	} finally {
		await unlink(temporary).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		});
	}
	const saved = await readIntent(dataDir, id);
	if (!saved) {
		throw new Error(`Inbox intent disappeared while being created: ${id}`);
	}
	return saved;
}

/** Find only this process generation's card; a restarted process gets a different ID. */
export function findInboxIntent(
	dataDir: string,
	input: Pick<InboxIntentInput, "formId" | "session" | "owner">
): Promise<InboxIntent | null> {
	return readIntent(dataDir, intentId(input));
}

/** Save the send result atomically. Until then a sweeper replays the intent. */
export async function recordInboxMessage(
	dataDir: string,
	intent: InboxIntent,
	messageId: string
): Promise<void> {
	if (!messageId) {
		throw new Error("Inbox message ID is empty");
	}
	if (!(await readIntent(dataDir, intent.id))) {
		throw new Error("Inbox intent no longer exists");
	}
	const path = messagePath(dataDir, intent.id);
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(messageId), {
			mode: 0o600,
			flag: "wx",
		});
		await rename(temporary, path);
	} finally {
		await unlink(temporary).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		});
	}
}

async function unlinkIfPresent(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
	}
}

async function removeOwnedContext(
	dataDir: string,
	intent: InboxIntent
): Promise<void> {
	if (intent.id !== intentId(intent)) {
		throw new Error("Inbox intent identity mismatch");
	}
	const root = join(dataDir, "inbox", "pi-agent-ask-context");
	const owned = inboxContextDirectory(dataDir, intent);
	try {
		const base = await lstat(root);
		if (base.isSymbolicLink() || !base.isDirectory()) {
			throw new Error("Inbox context root is not an owned directory");
		}
		const target = await lstat(owned);
		if (target.isSymbolicLink() || !target.isDirectory()) {
			throw new Error("Inbox context path is not an owned directory");
		}
		await rm(owned, { recursive: true, force: true });
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
	}
}

/** Forget an intent only after its thread has been archived. */
export async function removeInboxIntent(
	dataDir: string,
	intent: InboxIntent
): Promise<void> {
	await removeOwnedContext(dataDir, intent);
	await unlinkIfPresent(entryPath(dataDir, intent.id));
	await unlinkIfPresent(messagePath(dataDir, intent.id));
}

async function sweepOne(
	dataDir: string,
	intent: InboxIntent,
	call: InboxCall
): Promise<void> {
	let messageId = intent.messageId;
	if (!messageId) {
		const result = await call(
			intent.session,
			"send_message",
			intent.sendArgs,
			dataDir
		);
		if (
			!isRecord(result) ||
			typeof result.message_id !== "string" ||
			!result.message_id
		) {
			throw new Error(`Inbox replay returned no message ID for ${intent.id}`);
		}
		messageId = result.message_id;
	}
	await call(
		intent.session,
		"resolve_message",
		{ [MESSAGE_ID]: messageId, resolved: true },
		dataDir
	);
	await removeInboxIntent(dataDir, intent);
}

/** Sweep dead process generations. A failed operation leaves its intent for the next sweep. */
export async function sweepInboxCards(
	dataDir: string,
	options: InboxSweepOptions = {}
): Promise<void> {
	let files: string[];
	try {
		files = await readdir(directory(dataDir));
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return;
		}
		throw error;
	}
	const alive = options.alive ?? ownerState;
	const call = options.call ?? inboxCall;
	const failures: unknown[] = [];
	for (const name of files.filter((file) => FILE_PATTERN.test(file))) {
		try {
			const intent = await readIntent(dataDir, name.slice(0, -5));
			if (intent && (await alive(intent.owner)) === "dead") {
				await sweepOne(dataDir, intent, call);
			}
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) {
		throw new AggregateError(failures, "Inbox card sweep failed");
	}
}
