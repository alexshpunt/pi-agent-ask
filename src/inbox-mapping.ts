import type { RemoteAskAnswer, RemoteAskResponse } from "./remote-ask.ts";
import type { AskQuestion } from "./types.ts";

const SPACED_DASH = /(\s)([—–-])(?=\s)/g;
const SPACE = /\s+/g;
const UNSAFE_LINE = /\u2060|:::/;
const hasUnsafeLine = (text: string) =>
	UNSAFE_LINE.test(text) ||
	[...text].some((character) => character.charCodeAt(0) < 32);
const UNSAFE_LABEL = /[`*_[\]<>]/;
const WORD_JOINER = /\u2060/g;
const RESERVED_LINE =
	/^(?:id|key|question_id|decision-key|recommended|recommendation|stopped|holds up|replaces|stakes|shows|why|reversible|goal|assumes|context)\s*:/i;
const RECOMMENDED_MARKER = /(?:\(|\[)\s*recommended\s*(?:\)|\])/i;

/** Reject grammar we cannot reliably represent rather than risk a different answer. */
export function validateInboxForm(questions: AskQuestion[]): void {
	for (const question of questions) {
		if (
			hasUnsafeLine(question.prompt) ||
			RESERVED_LINE.test(question.prompt.trim())
		) {
			throw new Error(
				`Inbox cannot safely represent prompt for ${question.id}`
			);
		}
		for (const option of question.options) {
			if (
				hasUnsafeLine(option.label) ||
				UNSAFE_LABEL.test(option.label) ||
				RECOMMENDED_MARKER.test(option.label) ||
				(option.description && hasUnsafeLine(option.description))
			) {
				throw new Error(
					`Inbox cannot safely represent an option for ${question.id}`
				);
			}
		}
	}
}

const CONTEXT_DIRECTIVE =
	/(?:^|\n)\s*(?:::|[-*+]\s|\d+[.)]\s|(?:recommended|stopped|holds up|replaces|stakes|shows|why|reversible|goal|assumes|context):)/i;

export function contextNeedsAttachment(context: string): boolean {
	return context.split("\n").length > 3 || CONTEXT_DIRECTIVE.test(context);
}

/** Inbox answers identify choices by their displayed label, not ask's value. */
function inboxLabels(question: AskQuestion): string[] {
	// U+2060 is invisible but prevents Inbox from treating a spaced dash in a
	// label as the delimiter before its description.
	const labels = question.options.map((option) =>
		option.label.replace(SPACED_DASH, "$1\u2060$2")
	);
	const key = (label: string) => label.toLocaleLowerCase().replace(SPACE, " ");
	const counts = new Map<string, number>();
	for (const label of labels) {
		counts.set(key(label), (counts.get(key(label)) ?? 0) + 1);
	}
	const used = new Set(labels.map(key));
	return labels.map((label, index) => {
		if (counts.get(key(label)) === 1) {
			return label;
		}
		let suffix = index + 1;
		let candidate = `${label} (${suffix})`;
		while (used.has(key(candidate))) {
			suffix += 1;
			candidate = `${label} (${suffix})`;
		}
		used.add(key(candidate));
		return candidate;
	});
}

/** Render the question blocks; file contexts are resolved before this boundary. */
export function renderInboxForm(
	questions: AskQuestion[],
	agent: string,
	blocking: boolean
): string {
	validateInboxForm(questions);
	return questions
		.map((question) => {
			const labels = inboxLabels(question);
			const recommended = question.options.flatMap((option, index) =>
				option.recommended ? [labels[index]] : []
			);
			const lines = [
				question.type === "multi" ? ":::question-multi" : ":::question",
				question.prompt,
			];
			if (question.context) {
				lines.push("", question.context);
			}
			if (blocking) {
				lines.push("", `Stopped: ${agent} waits for this answer`);
			}
			lines.push("");
			question.options.forEach((option, index) => {
				lines.push(
					`- [ ] ${labels[index]}${option.description ? ` — ${option.description}` : ""}`
				);
			});
			if (recommended.length) {
				lines.push("", `Recommended: ${recommended.join(", ")}`);
			}
			lines.push(":::");
			return lines.join("\n");
		})
		.join("\n\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Confirm Inbox parsed the card as sent before accepting any response. */
export function validateInboxCard(
	raw: unknown,
	messageId: string,
	questions: AskQuestion[]
): void {
	if (
		!(
			isRecord(raw) &&
			isRecord(raw.thread) &&
			Array.isArray(raw.thread.messages)
		)
	) {
		throw new Error("Invalid Inbox card response");
	}
	const message = raw.thread.messages.find(
		(item: unknown) => isRecord(item) && item.id === messageId
	);
	if (
		!(isRecord(message) && Array.isArray(message.questions)) ||
		message.questions.length !== questions.length
	) {
		throw new Error("Inbox parsed a different question count");
	}
	for (const [index, question] of questions.entries()) {
		validateParsedQuestion(message.questions[index], question, index);
	}
}

function validateParsedQuestion(
	parsed: unknown,
	question: AskQuestion,
	index: number
): void {
	if (
		!isRecord(parsed) ||
		parsed.position !== index ||
		parsed.kind !== question.type ||
		parsed.prompt !== question.prompt ||
		!Array.isArray(parsed.choices) ||
		parsed.choices.length !== question.options.length
	) {
		throw new Error(`Inbox parsed question ${question.id} differently`);
	}
	const labels = inboxLabels(question);
	for (const [optionIndex, option] of question.options.entries()) {
		const choice: unknown = parsed.choices[optionIndex];
		if (
			!isRecord(choice) ||
			choice.label !== labels[optionIndex] ||
			(choice.description ?? undefined) !== option.description ||
			choice.recommended !== Boolean(option.recommended)
		) {
			throw new Error(`Inbox parsed choices for ${question.id} differently`);
		}
	}
}

export interface InboxQuestionRecord {
	answer?: {
		selected?: string[];
		other?: string;
		note?: string;
		skipped?: boolean;
	} | null;
	choices?: { label: string }[];
	position: number;
	// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
	sent_reply_id?: string | null;
	state: string;
}

/** Only sent answers from this reply count; a picked draft belongs to the person until Send. */
export function mapInboxAnswers(
	questions: AskQuestion[],
	records: InboxQuestionRecord[],
	replyId: string
): Extract<RemoteAskResponse, { kind: "answer" }> {
	const answers: Record<string, RemoteAskAnswer> = {};
	const skipped: string[] = [];
	for (const record of records) {
		const question = questions[record.position];
		if (
			!question ||
			record.state !== "sent" ||
			record.sent_reply_id !== replyId ||
			!record.answer
		) {
			continue;
		}
		if (record.answer.skipped) {
			skipped.push(question.id);
			continue;
		}
		answers[question.id] = mapInboxAnswer(question, record, record.answer);
	}
	return { kind: "answer", answers, ...(skipped.length ? { skipped } : {}) };
}

function mapInboxAnswer(
	question: AskQuestion,
	record: InboxQuestionRecord,
	answer: NonNullable<InboxQuestionRecord["answer"]>
): RemoteAskAnswer {
	const labels = (
		record.choices?.map((choice) => choice.label) ?? inboxLabels(question)
	).map((label) => label.replace(WORD_JOINER, ""));
	if (
		labels.length !== question.options.length ||
		new Set(labels).size !== labels.length
	) {
		throw new Error(`Ambiguous Inbox choices for question ${question.id}`);
	}
	const values = (answer.selected ?? []).map((label) => {
		const index = labels.indexOf(label.replace(WORD_JOINER, ""));
		if (index < 0) {
			throw new Error(`Unknown Inbox choice for question ${question.id}`);
		}
		return question.options[index].value;
	});
	return {
		values,
		...(answer.other ? { customText: answer.other } : {}),
		...(answer.note ? { note: answer.note } : {}),
	};
}
