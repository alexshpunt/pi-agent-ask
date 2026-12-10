import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inboxResponse } from "../src/inbox-response.ts";
import type { AskQuestion } from "../src/types.ts";

const SENT_REPLY_ID = "sent_reply_id";
const REPLY_TO = "reply_to";

const questions: AskQuestion[] = [
	{
		id: "q",
		label: "Q",
		prompt: "Choose?",
		type: "single",
		options: [{ label: "A", value: "a" }],
	},
];
function thread(
	attachment: { name: string; path: string; kind: string },
	skipped = false
) {
	return {
		thread: {
			messages: [
				{
					id: "ask",
					questions: [
						{
							position: 0,
							state: "sent",
							[SENT_REPLY_ID]: "reply",
							choices: [{ label: "A" }],
							answer: { selected: skipped ? [] : ["A"], skipped },
						},
					],
				},
				{
					id: "reply",
					[REPLY_TO]: "ask",
					author: { kind: "person" },
					body: "Answered 1 question.\n\nHello\n\n## Answers to your questions\n\n1 of 1 question answered.\n\n### Q1. Choose?\nAnswer: A",
					attachments: [attachment],
				},
			],
		},
	};
}

test("maps a pasted image to the first non-skipped question's note images", async () => {
	const root = await mkdtemp(join(tmpdir(), "ask-inbox-image-"));
	try {
		const dir = join(root, "inbox", "uploads");
		await mkdir(dir, { recursive: true });
		const path = join(dir, "test.png");
		const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
		await writeFile(path, bytes);
		const result = await inboxResponse(
			thread({ name: "test.png", path, kind: "image" }),
			"ask",
			questions,
			root
		);
		assert.equal(result?.kind, "answer");
		assert.ok(result && result.kind === "answer");
		assert.equal(result.comment, "Hello");
		assert.deepEqual(result.answers.q.values, ["a"]);
		assert.equal(
			result.answers.q.noteImages?.[0].data,
			bytes.toString("base64")
		);
		assert.equal(result.answers.q.noteImages?.[0].mimeType, "image/png");
		const skipped = await inboxResponse(
			thread({ name: "test.png", path, kind: "image" }, true),
			"ask",
			questions,
			root
		);
		assert.equal(skipped?.kind, "answer");
		assert.ok(skipped && skipped.kind === "answer");
		assert.deepEqual(skipped.skipped, ["q"]);
		assert.match(skipped.comment ?? "", /Attached: test\.png/);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
