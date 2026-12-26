import { button, count, create, drawing } from "./dom.js";
import {
	buildMessage,
	buildResponse,
	COMPLETION,
	findOpenRequests,
	REQUEST,
} from "./questions.js";
import { createReplyQuestions } from "./reply.js";
import { createStore } from "./store.js";
import { styles } from "./styles.js";
import { createTab } from "./tab.js";

/** The agent has the answer at once. If its outcome is not in the session after this time, the agent refused it. */
const OUTCOME_MS = 10_000;

/** Shows the questions of `ask_user` and those in the text of the agent, in the chat and in a tab of the side panel. */
// biome-ignore lint/style/noDefaultExport: Circus calls the default export.
export default function askUser(circus) {
	const { chat, kit } = circus;
	// Requests that wait for their outcome: { requestId, resolve }.
	let outcomes = [];
	let requests = new Map();
	let isReady = false;
	const store = createStore(circus, update);
	const tab = createTab(circus, store);
	const reply = createReplyQuestions(circus, {
		store,
		show: tab.show,
		changed: update,
	});
	const view = circus.addView("end-of-chat", drawRequests);
	isReady = true;
	circus.on("entries", update);
	circus.on("draft", () => {
		store.read();
		update();
	});
	update();

	/** The same objects for the same request, so that a form stays as it is. */
	function readRequests() {
		const completions = chat.entries(COMPLETION);
		const done = new Set(completions.map(({ requestId }) => requestId));
		outcomes = outcomes.filter(({ requestId, resolve }) => {
			if (done.has(requestId)) {
				resolve();
			}
			return !done.has(requestId);
		});
		const open = findOpenRequests(chat.entries(REQUEST), completions);
		requests = new Map(
			open.map((request) => [
				request.requestId,
				requests.get(request.requestId) ?? createGroup(request),
			])
		);
		return [...requests.values()];
	}
	function createGroup({ requestId, title, questions }) {
		const group = {
			id: requestId,
			title: title ?? "Questions of the agent",
			send: async (answers) =>
				respond(requestId, buildResponse(questions, await readFiles(answers))),
			cancel: () => respond(requestId, { kind: "cancel" }),
		};
		group.questions = questions.map((question) => ({
			...question,
			key: `${requestId}/${question.id}`,
			multi: question.type === "multi",
			group,
		}));
		return group;
	}
	const readFiles = (answers) =>
		Promise.all(
			answers.map(async (answer) => ({
				...answer,
				images: await Promise.all(
					answer.files.map(async (file) => ({
						id: crypto.randomUUID(),
						...(await chat.readPicture(file)),
					}))
				),
			}))
		);
	async function respond(requestId, response) {
		const outcome = new Promise((resolve, reject) => {
			outcomes.push({ requestId, resolve });
			outcomes.at(-1).reject = reject;
		});
		const own = outcomes.at(-1);
		await chat.send("ask:answer", { requestId, response });
		setTimeout(
			own.reject,
			OUTCOME_MS,
			new Error("The agent did not take the answer. Send it again.")
		);
		await outcome;
	}

	function drawRequests(box) {
		box.append(create("style", { textContent: styles }));
		for (const group of requests.values()) {
			const done = store.count(group);
			const total = group.questions.length;
			const open = group.questions.find((question) =>
				store.open().includes(question)
			);
			const row = button("view-row ask-call", "", () =>
				tab.show((open ?? group.questions[0]).key)
			);
			row.title = "Go to Questions";
			let facts = done
				? `${done} of ${total} answered`
				: count(total, "question");
			if (store.isSending(group)) {
				facts = "Sending…";
			} else if (store.faults.has(group.id)) {
				facts = "Not sent";
			}
			row.append(
				drawing(kit.icon("prompt")),
				create("span", { textContent: group.title }),
				create("small", { textContent: facts }),
				drawing(kit.goto)
			);
			box.append(row);
		}
	}
	function update() {
		if (!isReady) {
			return;
		}
		const inText = reply.group((questions, answers) =>
			chat.write(buildMessage(questions, answers))
		);
		store.setGroups([...(inText ? [inText] : []), ...readRequests()]);
		view.update();
		reply.paint();
		tab.paint();
		tab.settle();
	}
}
