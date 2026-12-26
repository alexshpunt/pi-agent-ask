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
	function save() {
		const texts = questionsOf(groups)
			.filter((question) => answerOf(question).text.trim())
			.map((question) => answerOf(question).text.trim());
		circus.draft.set({ answers, cancelled }, texts.join("\n\n"));
		changed();
	}
	function change(question, part) {
		answers[question.key] = { ...answerOf(question), ...part };
		save();
	}
	read();

	const store = {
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
			groups = next;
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
				await store.run([group], group.cancel);
			} else {
				cancelled = [...cancelled, group.id];
				save();
			}
		},
		reopen(group) {
			cancelled = cancelled.filter((id) => id !== group.id);
			save();
		},
		/** The questions of a group go away when the agent has its answers, so only a failure needs work here. */
		async run(some, act) {
			for (const { id } of some) {
				sending.add(id);
				faults.delete(id);
			}
			changed();
			for (const group of some) {
				try {
					await act(group.questions.map(answerOf));
					for (const { key } of group.questions) {
						delete answers[key];
					}
				} catch (error) {
					faults.set(group.id, error.message);
				}
				sending.delete(group.id);
			}
			save();
		},
		async send(some) {
			for (const group of some) {
				await store.run([group], group.send);
			}
		},
	};
	return store;
}
