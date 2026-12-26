import { answerWords, emptyAnswer, isAnswered } from "./questions.js";

/** What the user reads when an act of a group fails. */
const FAILURES = {
	send: "The answers were not sent",
	cancel: "The questions were not cancelled",
};

/**
 * The answers that are not sent. A group is one request of the tool or all questions of one answer of the agent:
 * { id, title, questions, send(answers), cancel() }. Without cancel() nobody waits for the outcome, so only the form goes.
 * A question has a key, which also finds its answer after a restart.
 */
export function createStore(circus, changed) {
	const sending = new Set();
	// What failed, by the ID of the group: { act, title, message }.
	const faults = new Map();
	let answers = {};
	let cancelled = [];
	let groups = [];

	const answerOf = ({ key }) => answers[key] ?? emptyAnswer();
	const questionsOf = (some) => some.flatMap(({ questions }) => questions);
	const isWaiting = ({ id }) => !cancelled.includes(id);
	/** While one group is on its way, the user can cancel the next one, or its question can end. */
	const canRun = ({ id }) =>
		groups.some((group) => group.id === id && isWaiting(group)) &&
		!sending.has(id);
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
		// Who answers after a failure wants to send, also if the failure was of Cancel.
		const group = groups.find(({ questions }) => questions.includes(question));
		faults.delete(group?.id);
		save();
	}
	read();

	/** The questions of a group go away when the agent has its answers, so only a failure needs work here. */
	async function run(group, act) {
		sending.add(group.id);
		faults.delete(group.id);
		changed();
		try {
			await group[act](group.questions.map(answerOf));
			for (const { key } of group.questions) {
				delete answers[key];
			}
		} catch (error) {
			faults.set(group.id, {
				act,
				title: FAILURES[act],
				message: error.message,
			});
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
				await run(group, "cancel");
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
				if (canRun(group)) {
					await run(group, "send");
				}
			}
		},
		async retry(some) {
			for (const group of some) {
				// A new answer clears the failure, and the user sends it himself.
				const fault = faults.get(group.id);
				if (fault && canRun(group)) {
					await run(group, fault.act);
				}
			}
		},
	};
}
