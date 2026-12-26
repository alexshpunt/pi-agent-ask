import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildMessage,
	buildResponse,
	contextOf,
	findAnswer,
	findOpenRequests,
	parseQuestion,
	// @ts-expect-error The window loads this file as it is, without types.
} from "../circus/questions.js";
import manifest from "../package.json" with { type: "json" };
import { parseRemoteResponse } from "../src/remote-ask.ts";

const request = { requestId: "r1", background: false };
const questions = [
	{
		id: "color",
		prompt: "Which color?",
		options: [
			{ value: "red", label: "Red" },
			{ value: "blue", label: "Blue" },
		],
	},
	{ id: "size", prompt: "Which size?", options: [] },
	{ id: "name", prompt: "Which name?", options: [] },
];
const image = { id: "i1", data: "iVBORw0K", mimeType: "image/png" };
const answer = (part = {}) => ({
	picked: [],
	text: "",
	files: [],
	images: [],
	skip: false,
	...part,
});

test("the window shows only the requests without an outcome", () => {
	const beside = { ...request, requestId: "r2", background: true };
	const stopping = { ...request, requestId: "r3" };
	assert.deepEqual(
		findOpenRequests([request, beside, stopping], [{ requestId: "r1" }]),
		[stopping, beside]
	);
});

test("a text is a note next to a choice and the answer without one", () => {
	const response = buildResponse(questions, [
		answer({
			picked: ["red"],
			text: "but dark",
			files: ["a"],
			images: [image],
		}),
		answer({ files: ["a"], images: [image] }),
		answer({ text: " " }),
	]);
	assert.deepEqual(response, {
		kind: "answer",
		answers: {
			color: { values: ["red"], note: "but dark", noteImages: [image] },
			size: { customImages: [image] },
		},
		skipped: ["name"],
	});
	assert.equal(parseRemoteResponse(response).ok, true);
});

test("the agent gets the reason of a question that is not needed", () => {
	const response = buildResponse(questions.slice(0, 2), [
		answer({ skip: true, picked: ["red"], text: "No colors here" }),
		answer({ skip: true }),
	]);
	assert.deepEqual(response, {
		kind: "answer",
		answers: {},
		skipped: ["color", "size"],
		comment: "Which color? Not needed: No colors here\nWhich size? Not needed",
	});
	assert.equal(parseRemoteResponse(response).ok, true);
});

test("a question in the text has its options below it", () => {
	assert.deepEqual(
		parseQuestion(
			"Where do we keep the drafts?\nThey are small.\n\n- In the host | one place (recommended)\n- In the page\n"
		),
		{
			prompt: "Where do we keep the drafts?\nThey are small.",
			multi: false,
			options: [
				{
					value: "In the host",
					label: "In the host",
					description: "one place",
					recommended: true,
				},
				{
					value: "In the page",
					label: "In the page",
					description: "",
					recommended: false,
				},
			],
		}
	);
	assert.equal(parseQuestion("Which?\n- [ ] One\n- [ ] Two").multi, true);
	assert.deepEqual(parseQuestion("What name?").options, []);
});

test("the window reads the question that the agent learns from", () => {
	const text = manifest.circus.instructions.join("\n");
	const [, source] = text.match(/```question\n([\s\S]*?)```/) ?? [];
	const { prompt, options } = parseQuestion(source);
	assert.equal(prompt, "Where do we keep the drafts?");
	assert.deepEqual(
		options.map((option: { recommended: boolean }) => option.recommended),
		[true, false]
	);
});

test("the context of a question has no other questions", () => {
	assert.equal(
		contextOf("Plan\n\n```question\nOne?\n- A\n```\n\nMore\n"),
		"Plan\n\n\nMore"
	);
});

test("the chat finds each answer in the message of the user", () => {
	const message = buildMessage(questions, [
		answer({ picked: ["red", "blue"], text: "but dark" }),
		answer({ skip: true }),
		answer(),
	]);
	assert.equal(
		message,
		"**Which color?** Red, Blue — but dark\n\n**Which size?** Not needed"
	);
	assert.equal(findAnswer(questions[0], message), "Red, Blue — but dark");
	assert.equal(findAnswer(questions[1], message), "Not needed");
	assert.equal(findAnswer(questions[2], message), undefined);
	assert.equal(
		findAnswer(
			questions[1],
			buildMessage(questions, [
				answer(),
				answer({ files: ["f.png"] }),
				answer(),
			])
		),
		"![Attachment](f.png)"
	);
});
