const REPLY_LEAD =
	/^(?:Answered \d+ questions?(?:, skipped \d+)?|Skipped \d+ questions?)\.$/;
const STILL_OPEN =
	/^(?:You have \d+ other questions? open in this thread\.|No questions? answered yet;).*(?:Inbox\.|closes\.)$/;
const ANSWER_COUNT = /^\d+ of \d+ questions? answered\.$/;

/** Recover the person's comment from the prose composed by Inbox 0.29.27.
 * Unknown formats remain intact: losing a comment is worse than including boilerplate.
 */
export function inboxReplyComment(body: string): string {
	const paragraphs = body.split("\n\n");
	const start = REPLY_LEAD.test(paragraphs[0] ?? "") ? 1 : 0;
	let end = paragraphs.length;
	for (let index = start; index < paragraphs.length; index += 1) {
		const paragraph = paragraphs[index] ?? "";
		if (STILL_OPEN.test(paragraph)) {
			end = index;
			break;
		}
		if (
			paragraph === "## Answers to your questions" &&
			ANSWER_COUNT.test(paragraphs[index + 1] ?? "")
		) {
			end = index;
			break;
		}
	}
	if (end === paragraphs.length) {
		return body;
	}
	return paragraphs.slice(start, end).join("\n\n").trim();
}
