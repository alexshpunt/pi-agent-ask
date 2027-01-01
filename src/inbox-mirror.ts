import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inboxCall, inboxDataDir, inboxEnabled } from "./inbox-client.ts";
import {
	contextNeedsAttachment,
	renderInboxForm,
	validateInboxCard,
	validateInboxForm,
} from "./inbox-mapping.ts";
import {
	createInboxIntent,
	currentInboxOwner,
	findInboxIntent,
	type InboxIntent,
	type InboxOwner,
	inboxContextDirectory,
	recordInboxMessage,
	removeInboxIntent,
	sweepInboxCards,
} from "./inbox-registry.ts";
import { inboxResponse } from "./inbox-response.ts";
import type { RemoteAskResponse } from "./remote-ask.ts";
import type { AskQuestion } from "./types.ts";

const exec = promisify(execFile);
const POLL_MS = 2500;

export interface InboxForm {
	background: boolean;
	id: string;
	questions: AskQuestion[];
	submit(response: RemoteAskResponse): boolean;
	title?: string;
}

interface MirroredForm {
	archiving?: Promise<void>;
	busy: boolean;
	closed: boolean;
	form: InboxForm;
	intent?: InboxIntent;
	posting?: Promise<void>;
	predecessor?: MirroredForm;
	validated?: boolean;
}

/** An Inbox is a second view of a form, never the owner of its answer. */
export class InboxMirror {
	private readonly forms = new Map<string, MirroredForm>();
	private dataDir?: string;
	private owner?: InboxOwner;
	private session?: string;
	private cwd?: string;
	private project?: string;
	private agent?: string;
	private timer?: ReturnType<typeof setInterval>;
	private sweeping = false;
	private stopped = false;
	private preserving = false;
	private ready?: Promise<void>;

	start(ctx: ExtensionContext): void {
		this.ready = this.initialize(ctx);
	}

	private async initialize(ctx: ExtensionContext): Promise<void> {
		try {
			const dataDir = await inboxDataDir();
			if (!(await inboxEnabled(dataDir))) {
				return;
			}
			try {
				await exec("plannotator", ["--version"], { timeout: 2000 });
			} catch {
				return;
			}
			this.dataDir = dataDir;
			const owner = await currentInboxOwner();
			if (!owner) {
				await this.log(
					"DEBUG: Inbox mirror disabled: process liveness cannot be verified"
				);
				return;
			}
			if (this.stopped) {
				return;
			}
			const sessionId = ctx.sessionManager.getSessionId();
			this.owner = owner;
			this.session = `ask-${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}`;
			this.cwd = safeHeader(ctx.cwd);
			[this.project, this.agent] = await Promise.all([
				projectOf(ctx.cwd),
				agentOf(ctx),
			]);
			this.agent = safeHeader(this.agent);
			if (this.stopped) {
				return;
			}
			await this.sweep();
			this.timer = setInterval(() => {
				this.tick().catch((error) => this.log(error));
			}, POLL_MS);
			this.timer.unref();
			for (const form of this.forms.values()) {
				this.post(form);
			}
		} catch (error) {
			await this.log(error);
		}
	}

	open(form: InboxForm): void {
		if (this.stopped) {
			return;
		}
		const existing = this.forms.get(form.id);
		if (existing && !existing.closed) {
			existing.form = form;
			return;
		}
		const entry: MirroredForm = {
			form,
			closed: false,
			busy: false,
			predecessor: existing,
		};
		this.forms.set(form.id, entry);
		if (this.owner) {
			this.post(entry);
		}
	}

	reconcile(prefix: string, ids: Set<string>): void {
		for (const id of this.forms.keys()) {
			if (id.startsWith(prefix) && !ids.has(id)) {
				this.close(id);
			}
		}
	}

	private post(entry: MirroredForm): void {
		if (entry.posting || entry.closed) {
			return;
		}
		entry.posting = this.postOnce(entry)
			.catch((error) => this.log(error))
			.finally(() => {
				entry.posting = undefined;
				if (entry.closed && !this.preserving) {
					this.archive(entry).catch((error) => this.log(error));
				}
			});
	}

	private async postOnce(entry: MirroredForm): Promise<void> {
		// A recovered form can reuse an ID while its previous card is closing.
		// Finish the old intent before looking up or creating the new one.
		if (entry.predecessor) {
			await this.archive(entry.predecessor);
			entry.predecessor = undefined;
		}
		const { dataDir, owner, session, project, agent } = this;
		if (
			!(dataDir && owner && session && project && agent) ||
			entry.closed ||
			this.stopped
		) {
			return;
		}
		const identity = { formId: entry.form.id, session, owner };
		entry.intent = (await findInboxIntent(dataDir, identity)) ?? undefined;
		try {
			validateInboxForm(entry.form.questions);
		} catch (error) {
			entry.closed = true;
			throw error;
		}
		const contextDir = inboxContextDirectory(dataDir, identity);
		const { questions, attachments } = await contextAttachments(
			entry.form.questions,
			contextDir
		);
		const body = `Asked by ${agent} · ${this.cwd}\n\n${renderInboxForm(questions, agent, !entry.form.background)}`;
		const sendArgs: Record<string, unknown> = {
			// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
			project_path: project,
			subject: inboxSubject(entry.form.title, agent),
			body,
			...(attachments.length ? { attachments } : {}),
		};
		const intent = await createInboxIntent(dataDir, { ...identity, sendArgs });
		entry.intent = intent;
		const messageId = await ensureInboxMessage(dataDir, intent);
		if (entry.closed || this.stopped) {
			return;
		}
		const parsed = await inboxCall(
			session,
			"read_thread",
			// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
			{ thread_id: messageId, format: "full" },
			dataDir
		);
		try {
			validateInboxCard(parsed, messageId, questions);
		} catch (error) {
			entry.closed = true;
			throw error;
		}
		entry.validated = true;
	}

	close(id: string): void {
		const entry = this.forms.get(id);
		if (!entry || entry.closed || this.preserving) {
			return;
		}
		entry.closed = true;
		this.archive(entry).catch((error) => this.log(error));
	}

	private archive(entry: MirroredForm): Promise<void> {
		entry.archiving ??= this.archiveOnce(entry).finally(() => {
			entry.archiving = undefined;
		});
		return entry.archiving;
	}

	private async archiveOnce(entry: MirroredForm): Promise<void> {
		await entry.posting;
		if (entry.predecessor) {
			await this.archive(entry.predecessor);
			entry.predecessor = undefined;
		}
		const intent = entry.intent;
		if (!(intent && this.dataDir)) {
			if (this.forms.get(entry.form.id) === entry) {
				this.forms.delete(entry.form.id);
			}
			return;
		}
		const messageId = await ensureInboxMessage(this.dataDir, intent);
		await inboxCall(
			intent.session,
			"resolve_message",
			// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
			{ message_id: messageId, resolved: true },
			this.dataDir
		);
		await removeInboxIntent(this.dataDir, intent);
		if (this.forms.get(entry.form.id) === entry) {
			this.forms.delete(entry.form.id);
		}
	}

	private async tick(): Promise<void> {
		if (this.stopped) {
			return;
		}
		await this.sweep();
		await Promise.all(
			[...this.forms.values()].map((entry) =>
				entry.closed
					? this.archive(entry).catch((error) => this.log(error))
					: this.poll(entry)
			)
		);
	}

	private async poll(entry: MirroredForm): Promise<void> {
		if (entry.closed || entry.busy || !this.dataDir) {
			return;
		}
		if (!(entry.intent?.messageId && entry.validated)) {
			this.post(entry);
			return;
		}
		entry.busy = true;
		try {
			const raw = await inboxCall(
				entry.intent.session,
				"read_thread",
				// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
				{ thread_id: entry.intent.messageId, format: "full" },
				this.dataDir
			);
			const response = await inboxResponse(
				raw,
				entry.intent.messageId,
				entry.form.questions,
				this.dataDir
			);
			if (
				response &&
				!entry.closed &&
				!this.stopped &&
				entry.form.submit(response)
			) {
				this.close(entry.form.id);
			}
		} catch (error) {
			await this.log(error);
		} finally {
			entry.busy = false;
		}
	}

	private async sweep(): Promise<void> {
		if (!this.dataDir || this.sweeping) {
			return;
		}
		this.sweeping = true;
		try {
			await sweepInboxCards(this.dataDir);
		} catch (error) {
			await this.log(error);
		} finally {
			this.sweeping = false;
		}
	}

	/** Reload retains the posted cards and drafts; other shutdowns withdraw them. */
	async shutdown(reload: boolean): Promise<void> {
		this.preserving = reload;
		this.stopped = true;
		if (this.timer) {
			clearInterval(this.timer);
		}
		await this.ready;
		if (reload) {
			return;
		}
		for (const entry of this.forms.values()) {
			entry.closed = true;
		}
		await Promise.all(
			[...this.forms.values()].map((entry) =>
				this.archive(entry).catch((error) => this.log(error))
			)
		);
	}

	private async log(error: unknown): Promise<void> {
		if (!this.dataDir || (error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return;
		}
		try {
			await appendFile(
				join(this.dataDir, "inbox", "pi-agent-ask.log"),
				`${new Date().toISOString()} ${String(error)}\n`,
				{ mode: 0o600 }
			);
		} catch {
			/* The terminal form remains available when logging fails. */
		}
	}
}

export function inboxSubject(title: string | undefined, agent: string): string {
	return safeHeader(title || `Question from ${agent}`);
}

function safeHeader(value: string): string {
	return [...value]
		.map((character) => {
			const code = character.charCodeAt(0);
			return code < 32 || code === 127 ? " " : character;
		})
		.join("")
		.replace(/:::/g, ": : :")
		.trim();
}

async function ensureInboxMessage(
	dataDir: string,
	intent: InboxIntent
): Promise<string> {
	if (intent.messageId) {
		return intent.messageId;
	}
	const result = await inboxCall(
		intent.session,
		"send_message",
		intent.sendArgs,
		dataDir
	);
	if (
		!result ||
		typeof result !== "object" ||
		!("message_id" in result) ||
		typeof result.message_id !== "string"
	) {
		throw new Error("Inbox send returned no message ID");
	}
	await recordInboxMessage(dataDir, intent, result.message_id);
	intent.messageId = result.message_id;
	return result.message_id;
}

async function contextAttachments(
	questions: AskQuestion[],
	dir: string
): Promise<{ questions: AskQuestion[]; attachments: string[] }> {
	const attachments: string[] = [];
	const mapped: AskQuestion[] = [];
	for (const [index, question] of questions.entries()) {
		if (!(question.context && contextNeedsAttachment(question.context))) {
			mapped.push(question);
			continue;
		}
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, `question-${index + 1}.txt`);
		await writeFile(path, question.context, { mode: 0o600 });
		attachments.push(path);
		mapped.push({ ...question, context: `[Question context](${path})` });
	}
	return { questions: mapped, attachments };
}

async function projectOf(cwd: string): Promise<string> {
	try {
		const result = await exec(
			"git",
			["rev-parse", "--path-format=absolute", "--git-common-dir"],
			{ cwd, timeout: 1500 }
		);
		const common = resolve(result.stdout.trim());
		return basename(common) === ".git" ? dirname(common) : cwd;
	} catch {
		return cwd;
	}
}

async function agentOf(ctx: ExtensionContext): Promise<string> {
	const id = process.env.HC_TERMINAL_ID;
	if (id) {
		try {
			const result = await exec("circus", ["get", id, "--json"], {
				timeout: 1000,
				maxBuffer: 2 * 1024 * 1024,
			});
			const data: unknown = JSON.parse(result.stdout);
			if (
				data &&
				typeof data === "object" &&
				"name" in data &&
				typeof data.name === "string" &&
				data.name.trim()
			) {
				return data.name;
			}
		} catch {
			/* Outside Herdr, use Pi's own name. */
		}
	}
	return ctx.sessionManager.getSessionName() || basename(ctx.cwd);
}
