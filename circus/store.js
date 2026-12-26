import { answerWords, emptyAnswer, isAnswered } from "./questions.js";

/**
 * The answers that are not sent. A group is one request of the tool or all questions of one answer of the agent:
 * { id, title, questions, send(answers) }. A question has a key, which also finds its answer after a restart.
 */
export function createStore(circus, changed) {
	const sending = new Set();
	const faults = new Map();
	let answers = {};
	let cancelled = [];
	let groups = [];

	const answerOf = ({ key }) => answers[key] ?? emptyAnswer();
	const questionsOf = (some) => some.flatMap(({ questions }) => questions);
	const isWaiting = ({ id }) => !cancelled.includes(id);
	const count = (group) =>
		group.questions.filter((question) => isAnswered(answerOf(question))).length;

	function read() {
		({ answers = {}, cancelled = [] } = circus.draft.get() ?? {});
		// Files do not survive the end of the window.
		for (const answer of Object.values(answers)) {
			answer.files = answer.files.filter(circus.kit.fileName);
		}
	}
	/** Keeps only what belongs to a question that waits. */
	function keep() {
		const questions = questionsOf(groups);
		const ids = groups.map(({ id }) => id);
		const texts = questions.map((question) => answerOf(question).text.trim());
		circus.draft.set(
			{
				answers: Object.fromEntries(
					questions
						.filter(({ key }) => answers[key])
						.map(({ key }) => [key, answers[key]])
				),
				cancelled: cancelled.filter((id) => ids.includes(id)),
			},
			texts.filter(Boolean).join("\n\n")
		);
	}
	function save() {
		keep();
		changed();
	}
	function change(question, part) {
		answers[question.key] = { ...answerOf(question), ...part };
		save();
	}
	read();

	/** The questions of a group go away when the agent has its answers, so only a failure needs work here. */
	async function run(group, act) {
		sending.add(group.id);
		faults.delete(group.id);
		changed();
		try {
			await act(group.questions.map(answerOf));
			for (const { key } of group.questions) {
				delete answers[key];
			}
		} catch (error) {
			faults.set(group.id, error.message);
		}
		sending.delete(group.id);
		save();
	}

	return {
		answerOf,
		change,
		count,
		faults,
		read,
		isSending: ({ id }) => sending.has(id),
		isCancelled: ({ id }) => cancelled.includes(id),
		waiting: () => groups.filter(isWaiting),
		questions: () => questionsOf(groups.filter(isWaiting)),
		open: () =>
			questionsOf(groups.filter(isWaiting)).filter(
				(question) => !isAnswered(answerOf(question))
			),
		ready: () => groups.filter((group) => isWaiting(group) && count(group) > 0),
		/** The words of an answer with the names of its files. */
		describe(question) {
			const answer = answerOf(question);
			const files = answer.files.map(circus.kit.fileName).join(", ");
			return (
				[answerWords(question, answer), files].filter(Boolean).join(" · ") ||
				"No answer"
			);
		},
		setGroups(next) {
			const keysOf = (some) => questionsOf(some).map(({ key }) => key);
			const isSame = String(keysOf(groups)) === String(keysOf(next));
			groups = next;
			if (!isSame) {
				keep();
			}
		},
		pick(question, index) {
			const { value } = question.options[index];
			const { picked } = answerOf(question);
			const others = question.multi
				? picked.filter((item) => item !== value)
				: [];
			change(question, {
				skip: false,
				picked: picked.includes(value) ? others : [...others, value],
			});
		},
		skip: (question) => change(question, { skip: !answerOf(question).skip }),
		async cancel(group) {
			if (group.cancel) {
				await run(group, group.cancel);
			} else {
				cancelled = [...cancelled, group.id];
				save();
			}
		},
		reopen(group) {
			cancelled = cancelled.filter((id) => id !== group.id);
			save();
		},
		async send(some) {
			for (const group of some) {
				await run(group, group.send);
			}
		},
	};
}
