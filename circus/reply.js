import { button, count, create, drawing } from "./dom.js";
import { chooseByKey, createFault, createForm } from "./form.js";
import {
	buildMessage,
	contextOf,
	findAnswer,
	parseQuestion,
} from "./questions.js";

/**
 * Questions in the text of the agent: \`\`\`question. They wait until the next message of the user, which also has the
 * answers. So nothing is stored, and it works with every agent.
 */
export function createReplyQuestions(circus, { store, show, changed }) {
	const { kit } = circus;
	let blocks = [];
	circus.addBlock("question", draw);

	function draw(box, { source, before, reply }) {
		const known = blocks.find((block) => block.box === box);
		if (known) {
			known.reply = reply;
			changed();
			return;
		}
		const question = {
			// An answer can ask the same under two headings.
			key: `text:${before.length}:${source}`,
			context: contextOf(before),
			...parseQuestion(source),
		};
		blocks.push({ box, question, reply });
		blocks.sort((one, other) =>
			one.box.compareDocumentPosition(other.box) ===
			Node.DOCUMENT_POSITION_FOLLOWING
				? -1
				: 1
		);
		changed();
	}
	/** The message with the answers is in the chat before the agent has it, and it can come back. */
	const isWaiting = ({ question, reply }) =>
		reply === undefined ||
		(question.group !== undefined && store.isSending(question.group));

	/** The chat draws later than the message goes, so the blocks get their reply here. */
	async function send(own, answers) {
		const message = buildMessage(
			own.map(({ question }) => question),
			answers
		);
		try {
			await circus.chat.write(message);
		} catch (error) {
			for (const block of own) {
				block.reply = undefined;
			}
			throw error;
		}
		for (const block of own) {
			block.reply ??= message;
		}
	}

	function drawForm(block, group) {
		const { box, question } = block;
		const goto = button(
			"iconbtn",
			"",
			() => show(question.key),
			"Go to Questions"
		);
		goto.append(drawing(kit.goto));
		block.form = createForm(question, {
			kit,
			store,
			aside: [goto],
			actions: [],
		});
		block.end = create("div");
		box.onkeydown = (event) => {
			if (event.target.tagName !== "TEXTAREA") {
				chooseByKey(question, store, event);
			}
		};
		const isLast = group.questions.at(-1) === question;
		box.replaceChildren(block.form.box, ...(isLast ? [block.end] : []));
	}
	function drawAnswer({ box, question, reply }, group) {
		const answer =
			reply === undefined ? "Cancelled" : findAnswer(question, reply);
		const text = create("div", { className: "md" });
		text.innerHTML = kit.markdown(answer ?? "No answer");
		box.replaceChildren(
			create("p", {}, create("strong", { textContent: question.prompt })),
			text
		);
		if (group && group.questions.at(-1) === question) {
			box.append(button("minibtn", "Answer anyway", () => store.reopen(group)));
		}
	}
	function paintEnd(end, group) {
		const fault = store.faults.get(group.id);
		if (fault) {
			end.replaceChildren(createFault(fault, () => store.retry([group])));
			return;
		}
		const isSending = store.isSending(group);
		const number = store.count(group);
		const text = number ? `Send ${count(number, "answer")}` : "Send answers";
		const send = button("mainbtn", isSending ? "Sending…" : text, () =>
			store.send([group])
		);
		send.disabled = isSending || number === 0;
		end.replaceChildren(create("div", { className: "ask-actions" }, send));
	}

	function paintBlock(block) {
		const { question, reply } = block;
		const group = isWaiting(block) ? question.group : undefined;
		const waits = group && !store.isCancelled(group);
		const mode = waits
			? `form ${group.questions.length} ${group.questions.at(-1) === question}`
			: `answer ${reply}`;
		if (block.mode !== mode) {
			block.mode = mode;
			(waits ? drawForm : drawAnswer)(block, group);
		}
		if (waits) {
			block.form.paint();
			block.form.box.inert = store.isSending(group);
			paintEnd(block.end, group);
		}
	}

	return {
		/** The questions of the last answer as one group, or undefined. */
		group() {
			blocks = blocks.filter(({ box }) => box.isConnected);
			const own = blocks.filter(isWaiting);
			if (own.length === 0) {
				return;
			}
			const questions = own.map(({ question }) => question);
			const group = {
				id: questions[0].key,
				title: "Questions in the chat",
				questions,
				send: (answers) => send(own, answers),
			};
			for (const question of questions) {
				question.group = group;
			}
			return group;
		},
		paint() {
			for (const block of blocks) {
				paintBlock(block);
			}
		},
	};
}
