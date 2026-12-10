import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxReplyComment } from "../src/inbox-reply.ts";

test("extracts the person's words from an Inbox 0.29.27 reply", () => {
	const body = `Answered 1 question.\n\nhello 2\n\nYou have 1 other question open in this thread. It stays open; the person will answer it in the Inbox. Don't re-ask it. If your work changed it (new pictures, choices or words), ask the new version and put the old one's id in supersedes, so its card closes.\n\n## Answers to your questions\n\n1 of 2 questions answered.\n\n### Q1. Choose? (line 2)\nAnswer: B (your recommendation)\nNote: test note\n\n### Unanswered\n- Q2. Choose more? (line 11)`;
	assert.equal(inboxReplyComment(body), "hello 2");
});

test("leaves unfamiliar reply formats intact rather than dropping words", () => {
	const body =
		"A heading I wrote\n\n## Answers to your questions\n\nMy own words";
	assert.equal(inboxReplyComment(body), body);
});
test("extracts words when every question was answered", () => {
	const body =
		"Answered 1 question.\n\nhello 3\n\n## Answers to your questions\n\n2 of 2 questions answered.\n\n### Q1. Choose? (line 2)\nAnswer: B";
	assert.equal(inboxReplyComment(body), "hello 3");
});

test("keeps an unfamiliar body even when its first line resembles a status", () => {
	const body = "Answered 1 question.\n\nHere is a different reply format.";
	assert.equal(inboxReplyComment(body), body);
});
