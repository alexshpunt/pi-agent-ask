/** Entry types that src/ask-history.ts stores in the session. */
export const REQUEST = "ask:history-request";
export const COMPLETION = "ask:history-completed";

const OPTION = /^\s*[-*] (?<box>\[[ x]\] )?(?<rest>.+)$/;
const RECOMMENDED = /\s*\(recommended\)\s*$/i;
const FENCE = /^```question\b[\s\S]*?^```\s*$/gm;

export const emptyAnswer = () => ({
	picked: [],
	text: "",
	files: [],
	skip: false,
});

/** Returns the requests without an outcome. Those that stop the agent go first, then the oldest. */
export function findOpenRequests(requests, completions) {
	const completed = new Set(completions.map(({ requestId }) => requestId));
	return requests
		.filter(({ requestId }) => !completed.has(requestId))
		.sort((one, other) => Number(one.background) - Number(other.background));
}

/**
 * Reads a question from the text of the agent. The lines above the options are the question. An option is
 * "- Label | description (recommended)". With "- [ ] Label" the user can choose several.
 */
export function parseQuestion(source) {
	const prompt = [];
	const options = [];
	let multi = false;
	for (const line of source.split("\n")) {
		const option = line.match(OPTION)?.groups;
		if (option) {
			multi ||= option.box !== undefined;
			const [label, ...about] = option.rest
				.replace(RECOMMENDED, "")
				.split(" | ");
			options.push({
				value: label.trim(),
				label: label.trim(),
				description: about.join(" | ").trim(),
				recommended: RECOMMENDED.test(option.rest),
			});
		} else if (line.trim()) {
			prompt.push(line.trim());
		}
	}
	return { prompt: prompt.join("\n"), options, multi };
}

/** The text above a question, without the other questions. */
export const contextOf = (before) => before.replaceAll(FENCE, "").trim();

export const isAnswered = ({ picked, text, files, skip }) =>
	skip || picked.length > 0 || text.trim() !== "" || files.length > 0;

/** The words of an answer, without its files. */
export function answerWords({ options }, { picked, text, skip }) {
	const note = text.trim();
	if (skip) {
		return note ? `Not needed: ${note}` : "Not needed";
	}
	const chosen = options
		.filter(({ value }) => picked.includes(value))
		.map(({ label }) => label);
	return [chosen.join(", "), note].filter(Boolean).join(" — ");
}

/** A text next to a choice is a note, a text alone is the answer. */
function toRemote({ picked, text, images }) {
	const isChoice = picked.length > 0;
	const words = isChoice ? "note" : "customText";
	const pictures = isChoice ? "noteImages" : "customImages";
	return {
		...(isChoice && { values: picked }),
		...(text.trim() && { [words]: text }),
		...(images.length > 0 && { [pictures]: images }),
	};
}

/**
 * Builds the response for src/circus-forms.ts. answers: { picked, text, skip, files, images } of each question, in
 * their order. The reason of "Not needed" goes into the comment.
 */
export function buildResponse(questions, answers) {
	const all = questions.map((question, index) => [question, answers[index]]);
	const isGiven = (answer) => !answer.skip && isAnswered(answer);
	const comment = all
		.filter(([, { skip }]) => skip)
		.map(
			([question, answer]) =>
				`${question.prompt} ${answerWords(question, answer)}`
		)
		.join("\n");
	return {
		kind: "answer",
		answers: Object.fromEntries(
			all
				.filter(([, answer]) => isGiven(answer))
				.map(([{ id }, answer]) => [id, toRemote(answer)])
		),
		skipped: all.filter(([, answer]) => !isGiven(answer)).map(([{ id }]) => id),
		...(comment && { comment }),
	};
}

const lead = ({ prompt }) => `**${prompt.replaceAll("\n", " ")}** `;

/** The message with the answers to questions in the text. */
export function buildMessage(questions, answers) {
	return questions
		.map((question, index) => [question, answers[index]])
		.filter(([, answer]) => isAnswered(answer))
		.map(([question, answer]) =>
			[
				lead(question) + answerWords(question, answer),
				...answer.files.map((file) => `![Attachment](${file})`),
			].join("\n\n")
		)
		.join("\n\n");
}

/** The answer in the message of the user after the question, or undefined. */
export function findAnswer(question, reply) {
	const start = reply.indexOf(lead(question));
	return start < 0
		? undefined
		: reply
				.slice(start + lead(question).length)
				.split("\n\n**")[0]
				.trim();
}
