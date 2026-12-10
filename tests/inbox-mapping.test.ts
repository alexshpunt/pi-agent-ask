import assert from "node:assert/strict";
import { test } from "node:test";
import {
	contextNeedsAttachment,
	mapInboxAnswers,
	renderInboxForm,
	validateInboxCard,
	validateInboxForm,
} from "../src/inbox-mapping.ts";
import { inboxSubject } from "../src/inbox-mirror.ts";
import type { AskQuestion } from "../src/types.ts";

const questions: AskQuestion[] = [
	{
		id: "one",
		label: "One",
		type: "single",
		prompt: "First?",
		context: "A short context.",
		options: [
			{ label: "Yes", value: "y", description: "proceed", recommended: true },
			{ label: "No", value: "n" },
		],
	},
	{
		id: "two",
		label: "Two",
		type: "multi",
		prompt: "Second?",
		options: [
			{ label: "A", value: "a", recommended: true },
			{ label: "B", value: "b", recommended: true },
		],
	},
];

test("renders the questions, choices, descriptions and recommendations in order", () => {
	const body = renderInboxForm(questions, "Agent", true);
	assert.match(body, /:::question\nFirst\?/);
	assert.match(body, /A short context\./);
	assert.match(body, /Stopped: Agent waits for this answer/);
	assert.match(body, /- \[ \] Yes — proceed/);
	assert.match(body, /Recommended: Yes/);
	assert.match(body, /:::question-multi\nSecond\?/);
	assert.match(body, /Recommended: A, B/);
});

test("uses the form title as the Inbox subject", () => {
	assert.equal(inboxSubject("Choose a release", "Agent"), "Choose a release");
	assert.equal(inboxSubject(undefined, "Agent"), "Question from Agent");
});

test("preserves single-choice options", () => {
	const body = renderInboxForm([questions[0]], "Agent", false);
	assert.match(body, /:::question\nFirst\?/);
	assert.match(body, /- \[ \] Yes/);
	assert.match(body, /- \[ \] No/);
});

test("preserves multiple-choice options", () => {
	const body = renderInboxForm([questions[1]], "Agent", false);
	assert.match(body, /:::question-multi\nSecond\?/);
	assert.match(body, /- \[ \] A/);
	assert.match(body, /- \[ \] B/);
});

test("preserves option descriptions", () => {
	assert.match(
		renderInboxForm([questions[0]], "Agent", false),
		/Yes — proceed/
	);
});

test("preserves single and multiple recommendations", () => {
	const body = renderInboxForm(questions, "Agent", false);
	assert.match(body, /Recommended: Yes/);
	assert.match(body, /Recommended: A, B/);
});

test("preserves question context", () => {
	assert.match(
		renderInboxForm([questions[0]], "Agent", false),
		/A short context\./
	);
});

test("attaches long or directive-like context instead of parsing it as choices", () => {
	assert.equal(contextNeedsAttachment("one\ntwo\nthree\nfour"), true);
	assert.equal(contextNeedsAttachment("Context:\n- option-like text"), true);
	assert.equal(contextNeedsAttachment("short context"), false);
});

test("refuses unsafe directives and a card parsed with different choices", () => {
	assert.throws(() =>
		validateInboxForm([{ ...questions[0], prompt: "First?\n:::" }])
	);
	const card = {
		thread: {
			messages: [
				{
					id: "card",
					questions: [
						{
							position: 0,
							kind: "single",
							prompt: "First?",
							choices: [
								{ label: "Yes", description: "proceed", recommended: true },
								{ label: "No", recommended: false },
							],
						},
					],
				},
			],
		},
	};
	validateInboxCard(card, "card", [questions[0]]);
	card.thread.messages[0].questions[0].choices[1].label = "Different";
	assert.throws(() => validateInboxCard(card, "card", [questions[0]]));
});

test("maps sent structured picks, Other, note and skipped, leaving picked drafts unanswered", () => {
	const response = mapInboxAnswers(
		questions,
		[
			{
				position: 0,
				state: "sent",
				// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
				sent_reply_id: "reply",
				answer: { selected: ["Yes"], note: "note" },
			},
			{
				position: 1,
				state: "sent",
				// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
				sent_reply_id: "reply",
				answer: { selected: ["A", "B"], other: "extra" },
			},
		],
		"reply"
	);
	assert.deepEqual(response, {
		kind: "answer",
		answers: {
			one: { values: ["y"], note: "note" },
			two: { values: ["a", "b"], customText: "extra" },
		},
	});
	assert.deepEqual(
		mapInboxAnswers(
			questions,
			[
				{
					position: 0,
					state: "sent",
					// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
					sent_reply_id: "reply",
					answer: { selected: [], skipped: true },
				},
				{ position: 1, state: "picked", answer: { selected: ["A"] } },
			],
			"reply"
		),
		{ kind: "answer", answers: {}, skipped: ["one"] }
	);
});

const sentRecord = (answer: {
	selected?: string[];
	other?: string;
	note?: string;
	skipped?: boolean;
}) => ({
	position: 0,
	state: "sent",
	// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
	sent_reply_id: "reply",
	answer,
});

test("maps a selected choice to its value", () => {
	assert.deepEqual(
		mapInboxAnswers(
			[questions[0]],
			[sentRecord({ selected: ["Yes"] })],
			"reply"
		),
		{ kind: "answer", answers: { one: { values: ["y"] } } }
	);
});

test("maps multiple selected choices to their values", () => {
	assert.deepEqual(
		mapInboxAnswers(
			[questions[1]],
			[sentRecord({ selected: ["A", "B"] })],
			"reply"
		),
		{ kind: "answer", answers: { two: { values: ["a", "b"] } } }
	);
});

test("maps Other text to a custom answer", () => {
	assert.deepEqual(
		mapInboxAnswers([questions[0]], [sentRecord({ other: "Custom" })], "reply"),
		{ kind: "answer", answers: { one: { values: [], customText: "Custom" } } }
	);
});

test("maps a per-question note", () => {
	assert.deepEqual(
		mapInboxAnswers([questions[0]], [sentRecord({ note: "Reason" })], "reply"),
		{ kind: "answer", answers: { one: { values: [], note: "Reason" } } }
	);
});

test("maps an explicitly skipped question", () => {
	assert.deepEqual(
		mapInboxAnswers([questions[0]], [sentRecord({ skipped: true })], "reply"),
		{ kind: "answer", answers: {}, skipped: ["one"] }
	);
});

test("distinguishes duplicate labels and Other equal to a label", () => {
	const duplicates: AskQuestion[] = [
		{
			id: "q",
			label: "Q",
			type: "multi",
			prompt: "Choose?",
			options: [
				{ label: "Same", value: "a" },
				{ label: "Same", value: "b" },
			],
		},
	];
	const body = renderInboxForm(duplicates, "Agent", false);
	assert.match(body, /Same \(1\)/);
	assert.match(body, /Same \(2\)/);
	assert.throws(
		() =>
			mapInboxAnswers(
				duplicates,
				[
					{
						position: 0,
						state: "sent",
						// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
						sent_reply_id: "r",
						choices: [{ label: "Same" }, { label: "Same" }],
						answer: { selected: ["Same"] },
					},
				],
				"r"
			),
		/Ambiguous Inbox choices/
	);
	assert.deepEqual(
		mapInboxAnswers(
			duplicates,
			[
				{
					position: 0,
					state: "sent",
					// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
					sent_reply_id: "r",
					answer: { selected: ["Same (2)"], other: "Same" },
				},
			],
			"r"
		),
		{ kind: "answer", answers: { q: { values: ["b"], customText: "Same" } } }
	);
});

test("spaced dashes survive Inbox parsing and its answer maps back to the value", () => {
	const form: AskQuestion[] = [
		{
			id: "q",
			label: "Q",
			type: "single",
			prompt: "Choose?",
			options: [
				{ label: "A — B", value: "ab" },
				{ label: "A — C", value: "ac" },
			],
		},
	];
	assert.match(renderInboxForm(form, "Agent", false), /A \u2060— B/);
	assert.deepEqual(
		mapInboxAnswers(
			form,
			[
				{
					position: 0,
					state: "sent",
					// biome-ignore lint/style/useNamingConvention: Plannotator Inbox wire field.
					sent_reply_id: "r",
					choices: [{ label: "A \u2060— B" }, { label: "A \u2060— C" }],
					answer: { selected: ["A \u2060— C"] },
				},
			],
			"r"
		),
		{ kind: "answer", answers: { q: { values: ["ac"] } } }
	);
});
