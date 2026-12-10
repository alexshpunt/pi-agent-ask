import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { type InboxQuestionRecord, mapInboxAnswers } from "./inbox-mapping.ts";
import { inboxReplyComment } from "./inbox-reply.ts";
import { REMOTE_ASK_LIMITS, type RemoteAskResponse } from "./remote-ask.ts";
import type { AskImage, AskQuestion } from "./types.ts";

const SENT_REPLY_ID = "sent_reply_id";

interface InboxAttachment {
	kind: string;
	name: string;
	path: string;
}
interface InboxPersonReply {
	attachments: InboxAttachment[];
	body: string;
	id: string;
}
interface InboxThreadRead {
	records: InboxQuestionRecord[];
	reply: InboxPersonReply;
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function attachmentsOf(value: unknown): InboxAttachment[] {
	if (value === undefined) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new Error("Invalid Inbox reply attachments");
	}
	return value.map((item: unknown) => {
		if (
			!(
				object(item) &&
				typeof item.name === "string" &&
				typeof item.path === "string" &&
				typeof item.kind === "string"
			)
		) {
			throw new Error("Invalid Inbox reply attachment");
		}
		return { name: item.name, path: item.path, kind: item.kind };
	});
}

function answerOf(value: unknown): InboxQuestionRecord["answer"] {
	if (value === null || value === undefined) {
		return null;
	}
	if (
		!(
			object(value) &&
			Array.isArray(value.selected) &&
			value.selected.every((v: unknown) => typeof v === "string")
		)
	) {
		throw new Error("Invalid Inbox question answer");
	}
	if (
		(value.other !== undefined && typeof value.other !== "string") ||
		(value.note !== undefined && typeof value.note !== "string") ||
		(value.skipped !== undefined && typeof value.skipped !== "boolean")
	) {
		throw new Error("Invalid Inbox question answer");
	}
	return {
		selected: value.selected as string[],
		other: value.other as string | undefined,
		note: value.note as string | undefined,
		skipped: value.skipped as boolean | undefined,
	};
}

function questionOf(item: unknown): InboxQuestionRecord {
	if (
		!(
			object(item) &&
			Number.isSafeInteger(item.position) &&
			typeof item.state === "string" &&
			Array.isArray(item.choices)
		)
	) {
		throw new Error("Invalid Inbox question record");
	}
	const choices = item.choices.map((choice: unknown) => {
		if (!(object(choice) && typeof choice.label === "string")) {
			throw new Error("Invalid Inbox choice");
		}
		return { label: choice.label };
	});
	const sentReplyId = item[SENT_REPLY_ID];
	if (
		sentReplyId !== null &&
		sentReplyId !== undefined &&
		typeof sentReplyId !== "string"
	) {
		throw new Error("Invalid Inbox reply reference");
	}
	return {
		position: item.position as number,
		state: item.state,
		choices,
		answer: answerOf(item.answer),
		[SENT_REPLY_ID]: sentReplyId as string | null | undefined,
	};
}

/** Parse the full MCP read before trusting it to complete a terminal form. */
export function inboxThreadReply(
	raw: unknown,
	messageId: string
): InboxThreadRead | null {
	if (
		!(object(raw) && object(raw.thread) && Array.isArray(raw.thread.messages))
	) {
		throw new Error("Invalid Inbox thread response");
	}
	const messages: unknown[] = raw.thread.messages;
	const original = messages.find(
		(message) => object(message) && message.id === messageId
	);
	if (!(object(original) && Array.isArray(original.questions))) {
		throw new Error("Inbox question message is missing");
	}
	const person = messages.find(
		(message) =>
			object(message) &&
			object(message.author) &&
			message.author.kind === "person" &&
			message.reply_to === messageId
	);
	if (!person) {
		return null;
	}
	if (
		!(
			object(person) &&
			typeof person.id === "string" &&
			typeof person.body === "string"
		)
	) {
		throw new Error("Invalid Inbox reply");
	}
	return {
		records: original.questions.map(questionOf),
		reply: {
			id: person.id,
			body: person.body,
			attachments: attachmentsOf(person.attachments),
		},
	};
}

function mimeOf(bytes: Buffer): string | undefined {
	if (
		bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	) {
		return "image/png";
	}
	if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
		return "image/jpeg";
	}
	if (
		bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
		bytes.subarray(0, 6).toString("ascii") === "GIF89a"
	) {
		return "image/gif";
	}
	if (
		bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
		bytes.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
}

async function replyImages(
	attachments: InboxAttachment[],
	dataDir: string
): Promise<{ images: AskImage[]; remaining: InboxAttachment[] }> {
	const images: AskImage[] = [];
	const remaining: InboxAttachment[] = [];
	let total = 0;
	let root: string;
	try {
		root = await realpath(resolve(dataDir, "inbox", "uploads"));
	} catch {
		return { images, remaining: attachments };
	}
	for (const attachment of attachments) {
		try {
			const path = await realpath(attachment.path);
			const rel = relative(root, path);
			if (
				!rel ||
				rel.startsWith("..") ||
				isAbsolute(rel) ||
				attachment.kind !== "image" ||
				images.length >= REMOTE_ASK_LIMITS.imagesPerEditor
			) {
				throw new Error("Not a supported Inbox image");
			}
			const info = await stat(path);
			if (
				!info.isFile() ||
				info.size > REMOTE_ASK_LIMITS.imageBytes ||
				total + info.size > REMOTE_ASK_LIMITS.totalImageBytes
			) {
				throw new Error("Inbox image is too large");
			}
			const bytes = await readFile(path);
			const mimeType = mimeOf(bytes);
			if (!mimeType) {
				throw new Error("Unrecognised Inbox image");
			}
			total += bytes.length;
			images.push({
				id: randomUUID(),
				mimeType,
				data: bytes.toString("base64"),
			});
		} catch {
			remaining.push(attachment);
		}
	}
	return { images, remaining };
}

/** Turn the first sent person reply into an ask response, never using a draft pick. */
export async function inboxResponse(
	raw: unknown,
	messageId: string,
	questions: AskQuestion[],
	dataDir: string
): Promise<RemoteAskResponse | null> {
	const thread = inboxThreadReply(raw, messageId);
	if (!thread) {
		return null;
	}
	const response = mapInboxAnswers(questions, thread.records, thread.reply.id);
	let comment = inboxReplyComment(thread.reply.body);
	const first = questions.find(
		(question) => !response.skipped?.includes(question.id)
	);
	const loaded = first
		? await replyImages(thread.reply.attachments, dataDir)
		: { images: [], remaining: thread.reply.attachments };
	if (first && loaded.images.length) {
		response.answers[first.id] = {
			...(response.answers[first.id] ?? {}),
			noteImages: loaded.images,
		};
	}
	const lines = loaded.remaining.map(
		(attachment) => `Attached: ${attachment.name} (${attachment.path})`
	);
	comment = [comment, ...lines].filter(Boolean).join("\n\n");
	return { ...response, ...(comment ? { comment } : {}) };
}
