import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	AskImage,
	AskQuestion,
	AskQuestionType,
	AskResult,
	AskSelectedOption,
	AskState,
	AskStateAnswer,
} from "./types.ts";

export const PI_ASK_STARTED_EVENT = "pi-agent-ask:started";
export const PI_ASK_COMPLETED_EVENT = "pi-agent-ask:completed";
export const PI_ASK_WITHDRAWN_EVENT = "pi-agent-ask:withdrawn";
export const PI_ASK_SUBMIT_EVENT = "pi-agent-ask:submit";
export const PI_ASK_SUBMIT_RESULT_EVENT = "pi-agent-ask:submit-result";

export type RemoteAskSource = "tool" | "ask:resume";

export interface RemoteAskAnswer {
	customImages?: AskImage[];
	customText?: string;
	note?: string;
	noteImages?: AskImage[];
	optionNoteImages?: Record<string, AskImage[]>;
	optionNotes?: Record<string, string>;
	values?: string[];
}

/** Limits of the GUI submit; the bridge contract (LPT-2296) freezes the same numbers. */
export const REMOTE_ASK_LIMITS = {
	/** Decoded bytes of one image. */
	imageBytes: 8 * 1024 * 1024,
	/** Images in one editor: custom answer, question note or one option note. */
	imagesPerEditor: 5,
	/** Decoded bytes of all images of one submit. */
	totalImageBytes: 24 * 1024 * 1024,
	/** UTF-16 code units of one text field (custom answer, note, comment). */
	textLength: 64 * 1024,
} as const;

const IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

export type RemoteAskResponse =
	| {
			answers: Record<string, RemoteAskAnswer>;
			/** The submit action's own comment, as the TUI review records it. */
			comment?: string;
			kind: "answer";
			/** Questions the user skipped explicitly, in any order; the result restores the original order. */
			skipped?: string[];
			/**
			 * The type the user presented a question as (the TUI's type key), by question id.
			 * A type equal to the current one changes nothing; a skipped question's entry is ignored.
			 */
			types?: Record<string, AskQuestionType>;
	  }
	| { comment?: string; kind: "cancel" };

export interface RemoteAskStartedEvent {
	createdAt: number;
	flowId: string;
	questions: AskQuestion[];
	source: RemoteAskSource;
	title?: string;
	toolCallId?: string;
	version: 1;
}

export interface RemoteAskCompletedEvent {
	completedAt: number;
	flowId: string;
	result: AskResult;
	source: RemoteAskSource;
	toolCallId?: string;
	version: 1;
}

export interface RemoteAskSubmitEvent {
	flowId: string;
	requestId: string;
	response: RemoteAskResponse;
	version: 1;
}

export type RemoteAskSubmitError =
	| "flow_not_found"
	| "invalid_answer"
	| "invalid_request";

export type RemoteAskSubmitResultEvent = {
	flowId: string;
	requestId: string;
	version: 1;
} & (
	| { ok: true }
	| { error: RemoteAskSubmitError; message: string; ok: false }
);

export interface RemoteAskFlowOptions {
	source: RemoteAskSource;
	toolCallId?: string;
}

export interface RemoteAskFlowInput extends RemoteAskFlowOptions {
	onSubmit: (response: RemoteAskResponse) => RemoteAskSubmitResolution;
	questions: AskQuestion[];
	title?: string;
}

interface ActiveRemoteAskFlow extends RemoteAskFlowInput {
	createdAt: number;
	flowId: string;
}

export type RemoteAskSubmitResolution =
	| { ok: true }
	| { error: RemoteAskSubmitError; message: string; ok: false };

export interface RemoteAskFlowHandle {
	complete: (result: AskResult) => void;
	dispose: () => void;
	flowId: string;
}

export interface RemoteAskRuntime {
	disposeAll: () => void;
	pendingFlows: () => Array<{
		flowId: string;
		title?: string;
		toolCallId?: string;
		questions: AskQuestion[];
		createdAt: number;
	}>;
	startFlow: (flow: RemoteAskFlowInput) => RemoteAskFlowHandle;
	submit: (
		flowId: string,
		response: RemoteAskResponse
	) => RemoteAskSubmitResolution;
}

type EventBus = ExtensionAPI["events"];

export function createRemoteAskRuntime(
	events: EventBus,
	onChange: () => void = () => {
		/* No observer. */
	}
): RemoteAskRuntime {
	const activeFlows = new Map<string, ActiveRemoteAskFlow>();
	const unsubscribeSubmit = events.on(PI_ASK_SUBMIT_EVENT, (data) => {
		handleSubmitEvent(events, activeFlows, data);
	});

	return {
		pendingFlows: () => [...activeFlows.values()],
		disposeAll() {
			activeFlows.clear();
			onChange();
			unsubscribeSubmit();
		},
		submit(flowId, response) {
			const flow = activeFlows.get(flowId);
			return flow
				? flow.onSubmit(response)
				: {
						ok: false,
						error: "flow_not_found",
						message: "Ask flow is not active.",
					};
		},
		startFlow(flow) {
			return startRemoteAskFlow(events, activeFlows, flow, onChange);
		},
	};
}

function handleSubmitEvent(
	events: EventBus,
	activeFlows: Map<string, ActiveRemoteAskFlow>,
	data: unknown
): void {
	const request = parseSubmitEvent(data);
	if (!request.ok) {
		emitSubmitResult(events, {
			version: 1,
			requestId: request.requestId,
			flowId: request.flowId,
			ok: false,
			error: "invalid_request",
			message: request.message,
		});
		return;
	}

	const event = request.event;
	const flow = activeFlows.get(event.flowId);
	if (!flow) {
		emitSubmitResult(events, failedSubmit(event));
		return;
	}

	emitSubmitResult(events, {
		version: 1,
		requestId: event.requestId,
		flowId: event.flowId,
		...flow.onSubmit(event.response),
	});
}

function startRemoteAskFlow(
	events: EventBus,
	activeFlows: Map<string, ActiveRemoteAskFlow>,
	flow: RemoteAskFlowInput,
	onChange: () => void
): RemoteAskFlowHandle {
	const flowId = createFlowId(flow.toolCallId);
	let completed = false;
	activeFlows.set(flowId, { ...flow, flowId, createdAt: Date.now() });
	onChange();
	queueMicrotask(() => {
		if (completed || !activeFlows.has(flowId)) {
			return;
		}
		events.emit(PI_ASK_STARTED_EVENT, {
			version: 1,
			flowId,
			toolCallId: flow.toolCallId,
			source: flow.source,
			title: flow.title,
			questions: cloneQuestions(flow.questions),
			createdAt: Date.now(),
		} satisfies RemoteAskStartedEvent);
	});

	return {
		flowId,
		complete(result) {
			if (completed) {
				return;
			}
			completed = true;
			activeFlows.delete(flowId);
			onChange();
			events.emit(PI_ASK_COMPLETED_EVENT, {
				version: 1,
				flowId,
				toolCallId: flow.toolCallId,
				source: flow.source,
				result,
				completedAt: Date.now(),
			} satisfies RemoteAskCompletedEvent);
		},
		dispose() {
			if (completed) {
				return;
			}
			completed = true;
			activeFlows.delete(flowId);
			onChange();
			events.emit(PI_ASK_WITHDRAWN_EVENT, {
				version: 1,
				flowId,
				toolCallId: flow.toolCallId,
			});
		},
	};
}

function cloneQuestions(questions: AskQuestion[]): AskQuestion[] {
	return questions.map((question) => ({
		...question,
		options: question.options.map((option) => ({ ...option })),
	}));
}

function emitSubmitResult(
	events: EventBus,
	result: RemoteAskSubmitResultEvent
): void {
	events.emit(PI_ASK_SUBMIT_RESULT_EVENT, result);
}

function failedSubmit(event: RemoteAskSubmitEvent): RemoteAskSubmitResultEvent {
	return {
		version: 1,
		requestId: event.requestId,
		flowId: event.flowId,
		ok: false,
		error: "flow_not_found",
		message: "Ask flow is not active.",
	};
}

export function applyRemoteAskResponse(
	state: AskState,
	response: RemoteAskResponse
): { state: AskState } & RemoteAskSubmitResolution {
	const comment = validateComment(response.comment);
	if (!comment.ok) {
		return { ...comment, state };
	}
	const submitNotes = comment.comment
		? {
				...state.submitNotes,
				[response.kind === "cancel" ? "cancel" : "submit"]: comment.comment,
			}
		: state.submitNotes;
	if (response.kind === "cancel") {
		return {
			ok: true,
			state: { ...state, submitNotes, cancelled: true, completed: true },
		};
	}

	const typed = applyTypes(state, response);
	if (!typed.ok) {
		return { ...typed, state };
	}
	const skipped = applySkips(typed.state, response);
	if (!skipped.ok) {
		return { ...skipped, state };
	}
	const validation = validateAnswerResponse(skipped.state, response);
	if (!validation.ok) {
		return { ...validation, state };
	}
	if (
		totalImageBytes(Object.values(validation.answers)) >
		REMOTE_ASK_LIMITS.totalImageBytes
	) {
		return {
			...invalidAnswer("The images of this answer are too large."),
			state,
		};
	}

	return {
		ok: true,
		state: {
			...skipped.state,
			submitNotes,
			answers: validation.answers,
			activeTabIndex: skipped.state.questions.length,
			activeSubmitActionIndex: 0,
			completed: true,
			view: { kind: "submit" },
		},
	};
}

function validateComment(
	comment: unknown
):
	| { comment: string | undefined; ok: true }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (comment === undefined) {
		return { ok: true, comment: undefined };
	}
	if (
		typeof comment !== "string" ||
		comment.length > REMOTE_ASK_LIMITS.textLength
	) {
		return invalidAnswer("The comment must be a string within the text limit.");
	}
	return { ok: true, comment: comment.trim() ? comment : undefined };
}

/**
 * Present questions as the user chose (the TUI's type key). Mirrors `setQuestionType`: the requested type is kept and
 * `presentedType` is set only while it differs from it. The answer is validated afterwards under the new type.
 */
function applyTypes(
	state: AskState,
	response: Extract<RemoteAskResponse, { kind: "answer" }>
):
	| { ok: true; state: AskState }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (response.types === undefined) {
		return { ok: true, state };
	}
	if (!isPlainObject(response.types)) {
		return invalidAnswer("Question types must be an object.");
	}
	const skipped = new Set(
		Array.isArray(response.skipped) ? response.skipped : []
	);
	const types = response.types as Record<string, unknown>;
	for (const [id, type] of Object.entries(types)) {
		if (!state.questions.some((question) => question.id === id)) {
			return invalidAnswer(`Unknown question id "${id}" in question types.`);
		}
		if (type !== "single" && type !== "multi") {
			return invalidAnswer(
				`The type for question "${id}" must be "single" or "multi".`
			);
		}
	}
	return {
		ok: true,
		state: {
			...state,
			questions: state.questions.map((question) => {
				const type = types[question.id] as AskQuestionType | undefined;
				if (!type || type === question.type || skipped.has(question.id)) {
					return question;
				}
				const requestedType = question.requestedType ?? question.type;
				return {
					...question,
					type,
					requestedType,
					presentedType: type === requestedType ? undefined : type,
				};
			}),
		},
	};
}

/** Move explicitly skipped questions out of navigation, keeping their original positions. */
function applySkips(
	state: AskState,
	response: Extract<RemoteAskResponse, { kind: "answer" }>
):
	| { ok: true; state: AskState }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (response.skipped === undefined) {
		return { ok: true, state };
	}
	if (
		!isStringArray(response.skipped) ||
		new Set(response.skipped).size !== response.skipped.length
	) {
		return invalidAnswer("Skipped question ids must be unique strings.");
	}
	const skippedQuestions: NonNullable<AskState["skippedQuestions"]> = [];
	for (const [index, question] of state.questions.entries()) {
		if (response.skipped.includes(question.id)) {
			skippedQuestions.push({ index, question });
		}
	}
	if (skippedQuestions.length !== response.skipped.length) {
		return invalidAnswer("A skipped question id is unknown.");
	}
	for (const id of response.skipped) {
		if (
			response.answers &&
			isPlainObject(response.answers) &&
			id in response.answers
		) {
			return invalidAnswer(
				`Question "${id}" cannot be both answered and skipped.`
			);
		}
	}
	return {
		ok: true,
		state: {
			...state,
			questions: state.questions.filter(
				(question) => !response.skipped?.includes(question.id)
			),
			skippedQuestions: [
				...(state.skippedQuestions ?? []),
				...skippedQuestions,
			],
		},
	};
}

function totalImageBytes(answers: AskStateAnswer[]): number {
	let total = 0;
	for (const answer of answers) {
		for (const images of [
			answer.customImages,
			answer.noteImages,
			...Object.values(answer.optionNoteImages ?? {}),
		]) {
			for (const image of images ?? []) {
				total += decodedBytes(image.data);
			}
		}
	}
	return total;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function decodedBytes(base64: string): number {
	let padding = 0;
	if (base64.endsWith("==")) {
		padding = 2;
	} else if (base64.endsWith("=")) {
		padding = 1;
	}
	return Math.floor((base64.length * 3) / 4) - padding;
}

function isWellFormedImage(
	image: unknown
): image is { data: string; id: string; mimeType: string } {
	return (
		isPlainObject(image) &&
		typeof image.id === "string" &&
		typeof image.mimeType === "string" &&
		typeof image.data === "string" &&
		IMAGE_MIME_TYPES.has(image.mimeType) &&
		BASE64_PATTERN.test(image.data) &&
		image.data.length % 4 === 0
	);
}

function normalizeImages(
	value: unknown,
	where: string
):
	| { images: AskImage[] | undefined; ok: true }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (value === undefined) {
		return { ok: true, images: undefined };
	}
	if (
		!Array.isArray(value) ||
		value.length > REMOTE_ASK_LIMITS.imagesPerEditor
	) {
		return invalidAnswer(`Images for ${where} must be a short list.`);
	}
	const images: AskImage[] = [];
	for (const image of value) {
		if (!isWellFormedImage(image)) {
			return invalidAnswer(`An image for ${where} is not valid.`);
		}
		if (decodedBytes(image.data) > REMOTE_ASK_LIMITS.imageBytes) {
			return invalidAnswer(`An image for ${where} is too large.`);
		}
		images.push({ id: image.id, mimeType: image.mimeType, data: image.data });
	}
	return { ok: true, images: images.length ? images : undefined };
}

function validateAnswerResponse(
	state: AskState,
	response: Extract<RemoteAskResponse, { kind: "answer" }>
):
	| { answers: Record<string, AskStateAnswer>; ok: true }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (!isPlainObject(response.answers)) {
		return invalidAnswer("Answer response must include an answers object.");
	}

	const answers: Record<string, AskStateAnswer> = {};
	for (const [questionId, answer] of Object.entries(response.answers)) {
		const question = state.questions.find(
			(candidate) => candidate.id === questionId
		);
		if (!question) {
			return invalidAnswer(`Unknown question id "${questionId}".`);
		}
		const normalized = normalizeRemoteAnswer(question, answer);
		if (!normalized.ok) {
			return normalized;
		}
		answers[questionId] = normalized.answer;
	}

	return { ok: true, answers };
}

function normalizeRemoteAnswer(
	question: AskQuestion,
	answer: unknown
):
	| { answer: AskStateAnswer; ok: true }
	| { error: "invalid_answer"; message: string; ok: false } {
	const parts = parseRemoteAnswerParts(question, answer);
	if (!parts.ok) {
		return parts;
	}
	const selected = normalizeSelectedValues(question, parts.values);
	if (!selected.ok) {
		return selected;
	}
	const optionNotes = normalizeOptionNotes(question, parts.optionNotes);
	if (!optionNotes.ok) {
		return optionNotes;
	}

	const images = normalizeAnswerImages(question, answer);
	if (!images.ok) {
		return images;
	}
	if (
		images.customImages &&
		question.type !== "multi" &&
		selected.selected.length > 0
	) {
		return invalidAnswer(
			`Question "${question.id}" cannot combine a selected value and custom images.`
		);
	}

	return {
		ok: true,
		answer: buildRemoteAnswer(
			parts,
			selected.selected,
			optionNotes.optionNotes,
			images
		),
	};
}

function buildRemoteAnswer(
	parts: { customText?: string; note?: string },
	selected: AskSelectedOption[],
	optionNotes: AskStateAnswer["optionNotes"],
	images: {
		customImages: AskImage[] | undefined;
		noteImages: AskImage[] | undefined;
		optionNoteImages: Record<string, AskImage[]> | undefined;
	}
): AskStateAnswer {
	const trimmedCustomText = parts.customText?.trim();
	return {
		selected,
		customSelected: trimmedCustomText || images.customImages ? true : undefined,
		customText: trimmedCustomText ? parts.customText : undefined,
		note: parts.note?.trim() ? parts.note : undefined,
		optionNotes,
		...(images.customImages ? { customImages: images.customImages } : {}),
		...(images.noteImages ? { noteImages: images.noteImages } : {}),
		...(images.optionNoteImages
			? { optionNoteImages: images.optionNoteImages }
			: {}),
	};
}

function normalizeAnswerImages(
	question: AskQuestion,
	answer: unknown
):
	| {
			customImages: AskImage[] | undefined;
			noteImages: AskImage[] | undefined;
			ok: true;
			optionNoteImages: Record<string, AskImage[]> | undefined;
	  }
	| { error: "invalid_answer"; message: string; ok: false } {
	const source = answer as Record<string, unknown>;
	const custom = normalizeImages(
		source.customImages,
		`question "${question.id}" answer`
	);
	if (!custom.ok) {
		return custom;
	}
	const note = normalizeImages(
		source.noteImages,
		`question "${question.id}" note`
	);
	if (!note.ok) {
		return note;
	}
	const optionNotes = normalizeOptionNoteImages(
		question,
		source.optionNoteImages
	);
	if (!optionNotes.ok) {
		return optionNotes;
	}
	return {
		ok: true,
		customImages: custom.images,
		noteImages: note.images,
		optionNoteImages: optionNotes.images,
	};
}

function normalizeOptionNoteImages(
	question: AskQuestion,
	raw: unknown
):
	| { images: Record<string, AskImage[]> | undefined; ok: true }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (raw === undefined) {
		return { ok: true, images: undefined };
	}
	if (!isPlainObject(raw)) {
		return invalidAnswer(
			`Option note images for "${question.id}" must be an object.`
		);
	}
	const byOption: Record<string, AskImage[]> = {};
	for (const [value, list] of Object.entries(raw)) {
		if (!question.options.some((option) => option.value === value)) {
			return invalidAnswer(
				`Unknown option note image value "${value}" for question "${question.id}".`
			);
		}
		const images = normalizeImages(list, `option "${value}" note`);
		if (!images.ok) {
			return images;
		}
		if (images.images) {
			byOption[value] = images.images;
		}
	}
	return {
		ok: true,
		images: Object.keys(byOption).length > 0 ? byOption : undefined,
	};
}

function parseRemoteAnswerParts(
	question: AskQuestion,
	answer: unknown
):
	| {
			customText?: string;
			note?: string;
			ok: true;
			optionNotes?: Record<string, string>;
			values: string[];
	  }
	| { error: "invalid_answer"; message: string; ok: false } {
	if (!isPlainObject(answer)) {
		return invalidAnswer(
			`Answer for question "${question.id}" must be an object.`
		);
	}
	if (answer.values !== undefined && !isStringArray(answer.values)) {
		return invalidAnswer(
			`Answer values for question "${question.id}" must be strings.`
		);
	}
	const values = answer.values ?? [];
	const scalarError = validateRemoteAnswerScalars(question, answer, values);
	if (scalarError) {
		return scalarError;
	}
	return {
		ok: true,
		values,
		customText: answer.customText as string | undefined,
		note: answer.note as string | undefined,
		optionNotes: answer.optionNotes as Record<string, string> | undefined,
	};
}

function validateRemoteAnswerScalars(
	question: AskQuestion,
	answer: Record<string, unknown>,
	values: string[]
): { error: "invalid_answer"; message: string; ok: false } | undefined {
	if (new Set(values).size !== values.length) {
		return invalidAnswer(
			`Answer values for question "${question.id}" must be unique.`
		);
	}
	if (question.type !== "multi" && values.length > 1) {
		return invalidAnswer(
			`Question "${question.id}" accepts only one selected value.`
		);
	}
	if (
		answer.customText !== undefined &&
		typeof answer.customText !== "string"
	) {
		return invalidAnswer(
			`Custom text for question "${question.id}" must be a string.`
		);
	}
	if (
		typeof answer.customText === "string" &&
		answer.customText.trim() &&
		question.type !== "multi" &&
		values.length > 0
	) {
		return invalidAnswer(
			`Question "${question.id}" cannot combine a selected value and custom text.`
		);
	}
	if (answer.note !== undefined && typeof answer.note !== "string") {
		return invalidAnswer(
			`Note for question "${question.id}" must be a string.`
		);
	}
	if (answer.optionNotes !== undefined && !isStringRecord(answer.optionNotes)) {
		return invalidAnswer(
			`Option notes for question "${question.id}" must be string values.`
		);
	}
	if (hasOverlongText(answer)) {
		return invalidAnswer(
			`A text of question "${question.id}" is longer than ${REMOTE_ASK_LIMITS.textLength} characters.`
		);
	}
}

function hasOverlongText(answer: Record<string, unknown>): boolean {
	const texts = [
		answer.customText,
		answer.note,
		...Object.values((answer.optionNotes ?? {}) as Record<string, string>),
	];
	return texts.some(
		(text) =>
			typeof text === "string" && text.length > REMOTE_ASK_LIMITS.textLength
	);
}

function normalizeSelectedValues(
	question: AskQuestion,
	values: string[]
):
	| { ok: true; selected: AskSelectedOption[] }
	| { error: "invalid_answer"; message: string; ok: false } {
	const selected: AskSelectedOption[] = [];
	for (const value of values) {
		const optionIndex = question.options.findIndex(
			(option) => option.value === value
		);
		if (optionIndex < 0) {
			return invalidAnswer(
				`Unknown option value "${value}" for question "${question.id}".`
			);
		}
		const option = question.options[optionIndex];
		selected.push({
			value: option.value,
			label: option.label,
			index: optionIndex + 1,
		});
	}
	return { ok: true, selected };
}

function normalizeOptionNotes(
	question: AskQuestion,
	optionNotes: Record<string, string> | undefined
):
	| { ok: true; optionNotes?: Record<string, string> }
	| { error: "invalid_answer"; message: string; ok: false } {
	const entries = Object.entries(optionNotes ?? {}).filter(([, value]) =>
		value.trim()
	);
	for (const [value] of entries) {
		if (!question.options.some((option) => option.value === value)) {
			return invalidAnswer(
				`Unknown option note value "${value}" for question "${question.id}".`
			);
		}
	}
	return {
		ok: true,
		optionNotes: entries.length > 0 ? Object.fromEntries(entries) : undefined,
	};
}

function parseSubmitEvent(
	data: unknown
):
	| { event: RemoteAskSubmitEvent; ok: true }
	| { flowId: string; message: string; ok: false; requestId: string } {
	const fallback = { requestId: "", flowId: "" };
	if (!isPlainObject(data)) {
		return {
			...fallback,
			ok: false,
			message: "Submit event must be an object.",
		};
	}
	const requestId = typeof data.requestId === "string" ? data.requestId : "";
	const flowId = typeof data.flowId === "string" ? data.flowId : "";
	if (data.version !== 1) {
		return {
			requestId,
			flowId,
			ok: false,
			message: "Submit event version must be 1.",
		};
	}
	if (!requestId) {
		return {
			requestId,
			flowId,
			ok: false,
			message: "Submit event requestId is required.",
		};
	}
	if (!flowId) {
		return {
			requestId,
			flowId,
			ok: false,
			message: "Submit event flowId is required.",
		};
	}
	const response = parseRemoteResponse(data.response);
	if (!response.ok) {
		return { requestId, flowId, ok: false, message: response.message };
	}
	return {
		ok: true,
		event: {
			version: 1,
			requestId,
			flowId,
			response: response.response,
		},
	};
}

/** Parse the explicit response envelope; applyRemoteAskResponse validates its answers. */
export function parseRemoteResponse(
	data: unknown
): { ok: true; response: RemoteAskResponse } | { message: string; ok: false } {
	if (!isPlainObject(data)) {
		return { ok: false, message: "Submit response must be an object." };
	}
	if (data.kind === "cancel") {
		return {
			ok: true,
			response: {
				kind: "cancel",
				...(data.comment === undefined
					? {}
					: { comment: data.comment as string }),
			},
		};
	}
	if (data.kind === "answer") {
		return {
			ok: true,
			response: {
				kind: "answer",
				answers: data.answers as Record<string, RemoteAskAnswer>,
				...(data.comment === undefined
					? {}
					: { comment: data.comment as string }),
				...(data.skipped === undefined
					? {}
					: { skipped: data.skipped as string[] }),
				...(data.types === undefined
					? {}
					: { types: data.types as Record<string, AskQuestionType> }),
			},
		};
	}
	return {
		ok: false,
		message: 'Submit response kind must be "answer" or "cancel".',
	};
}

function invalidAnswer(message: string): {
	error: "invalid_answer";
	message: string;
	ok: false;
} {
	return { ok: false, error: "invalid_answer", message };
}

function createFlowId(toolCallId?: string): string {
	if (toolCallId) {
		return `tool:${toolCallId}`;
	}
	return `flow:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((item) => typeof item === "string")
	);
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return (
		isPlainObject(value) &&
		Object.values(value).every((item) => typeof item === "string")
	);
}
