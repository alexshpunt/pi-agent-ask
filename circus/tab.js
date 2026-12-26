import { button, count, create, drawing } from "./dom.js";
import { chooseByKey, createFault, createForm, leadOf } from "./form.js";
import { isAnswered } from "./questions.js";

const ALL = "all";
const STEPS = new Map([
	["ArrowLeft", -1],
	["ArrowRight", 1],
]);
const LETTER = /^[^\s\d]$/u;

/** The tab Questions in the side panel: one question with its context, or the list of all answers. */
export function createTab(circus, store) {
	const { kit } = circus;
	const tab = circus.addTab({
		name: "Questions",
		icon: "prompt",
		open: () => show(current),
	});
	const { box } = tab;
	// The height of the question, and the place in each context.
	const size = { value: 0 };
	const scroll = new Map();
	let current = ALL;
	let form;
	let drawn;

	const find = () => store.questions().find(({ key }) => key === current);
	const all = button("", "All", () =>
		show(current === ALL ? (store.open()[0]?.key ?? ALL) : ALL)
	);
	const steps = create("div", { className: "ask-steps" });
	const cancel = button("", "Cancel", () => store.cancel(find().group));
	const body = create("div");
	const end = create("div", { className: "ask-end" });
	const next = button("mainbtn", "Next", forward, "Enter");
	next.removeAttribute("aria-label");
	box.classList.add("ask-user-tab");
	box.append(
		create("div", { className: "review-bar" }, all, steps, cancel),
		body,
		end
	);
	box.addEventListener("keydown", onKey);
	let shownBody = body;

	function paintBar() {
		const shown = store.questions();
		steps.replaceChildren(
			...shown.map((question, index) => {
				const answer = store.answerOf(question);
				const isDone = isAnswered(answer);
				const mark = button("", "", () => show(question.key));
				if (isDone && !answer.skip) {
					mark.append(drawing(kit.textIcon("tick")));
				} else {
					mark.textContent = answer.skip ? "–" : String(index + 1);
				}
				mark.title = `${index + 1}. ${question.prompt}\n${store.describe(question)}`;
				mark.setAttribute("aria-label", mark.title);
				mark.setAttribute("aria-pressed", question.key === current);
				return mark;
			})
		);
		steps
			.querySelector("[aria-pressed=true]")
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
		all.setAttribute("aria-pressed", current === ALL);
		const question = find();
		cancel.hidden = !question;
		if (question) {
			cancel.title = `Cancel ${count(question.group.questions.length, "question")} of “${question.group.title}”`;
		}
		const hasMore = store.open().some(({ key }) => key !== current);
		next.textContent = hasMore ? "Next" : "Check answers";
		const left = store.open().length;
		tab.rename(left ? `Questions ${left}` : "Questions");
	}
	function paintEnd() {
		const waiting = store.waiting();
		const isSending = waiting.some(store.isSending);
		const failed = waiting.filter(({ id }) => store.faults.has(id));
		const ready = store.ready().filter((group) => !failed.includes(group));
		const parts = [];
		if (failed.length > 0 && !isSending) {
			const fault = store.faults.get(failed[0].id);
			parts.push(createFault(fault, () => store.retry(failed)));
		}
		if (ready.length > 0 || isSending) {
			const number = ready.reduce((sum, group) => sum + store.count(group), 0);
			const text = isSending ? "Sending…" : `Send ${count(number, "answer")}`;
			const send = button("mainbtn", text, () => store.send(ready));
			send.disabled = isSending;
			parts.push(create("div", { className: "ask-actions" }, send));
		}
		end.hidden = current !== ALL || parts.length === 0;
		end.replaceChildren(...parts);
	}
	function drawQuestion(question) {
		form = createForm(question, { kit, store, actions: [next] });
		const answer = create("div", { className: "ask-answer" }, form.box);
		if (!question.context) {
			return answer;
		}
		const text = create("div", { className: "reply md" });
		text.innerHTML = kit.markdown(question.context);
		const page = create(
			"div",
			{ className: "ask-context review-page", tabIndex: 0 },
			text
		);
		page.setAttribute("aria-label", "Context");
		page.addEventListener("scroll", () =>
			scroll.set(question.key, page.scrollTop)
		);
		requestAnimationFrame(() => {
			page.scrollTop = scroll.get(question.key) ?? 0;
		});
		const label = "Height of the question";
		return kit.split({ top: page, bottom: answer, label, size });
	}
	function drawList() {
		const list = create("div", { className: "ask-list" });
		let number = 0;
		for (const group of store.waiting()) {
			const isSending = store.isSending(group);
			list.append(
				create(
					"div",
					{ className: "ask-group" },
					create("strong", { textContent: group.title }),
					isSending
						? create("small", { textContent: "Sending…" })
						: button("minibtn", "Cancel", () => store.cancel(group))
				),
				create(
					"div",
					{ className: "ask-options" },
					...group.questions.map((question) => {
						number += 1;
						const answer = store.answerOf(question);
						const mark = isAnswered(answer) ? "tick" : String(number);
						const row = button("view-row ask-row", "", () =>
							show(question.key)
						);
						row.disabled = isSending;
						row.append(
							leadOf(kit, answer.skip ? "–" : mark),
							create("span", { textContent: question.prompt }),
							create("small", { textContent: store.describe(question) })
						);
						return row;
					})
				)
			);
		}
		if (number === 0) {
			list.append(
				create("small", { textContent: "No questions wait for an answer" })
			);
		}
		return list;
	}
	function drawBody() {
		// A form with the focus must stay on the page while the user types.
		if (current !== ALL && drawn === current) {
			return;
		}
		form = undefined;
		const question = find();
		const fresh = question ? drawQuestion(question) : drawList();
		// An equal list stays, with its place and its focus.
		if (question || !fresh.isEqualNode(shownBody)) {
			shownBody.replaceWith(fresh);
			shownBody = fresh;
		}
		drawn = current;
	}
	function paint() {
		if (!tab.isOpen()) {
			return;
		}
		if (current !== ALL && !(find() && !store.isSending(find().group))) {
			current = ALL;
		}
		drawBody();
		form?.paint();
		paintBar();
		paintEnd();
	}
	function show(key) {
		current = key;
		tab.open();
		paint();
		box.focus({ preventScroll: true });
	}
	/** To the next open question after this one, or to the list of all answers. */
	function forward() {
		if (current === ALL) {
			return end.querySelector("button:enabled")?.click();
		}
		const keys = store.questions().map(({ key }) => key);
		const left = store
			.open()
			.map(({ key }) => key)
			.filter((key) => key !== current);
		const after = left.find((key) => keys.indexOf(key) > keys.indexOf(current));
		show(after ?? left[0] ?? ALL);
	}
	function step(by) {
		const keys = [ALL, ...store.questions().map((question) => question.key)];
		const wanted = keys[keys.indexOf(current) + by];
		if (wanted) {
			show(wanted);
		}
	}
	function onKey(event) {
		const { key, target } = event;
		if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) {
			return;
		}
		// An option keeps the focus after a click, and Enter must not take the choice back.
		const hasOwnEnter = target.closest("a,button:not([role]),.sash");
		if (key === "Enter" && !event.shiftKey && !hasOwnEnter) {
			event.preventDefault();
			forward();
		} else if (target.tagName !== "TEXTAREA") {
			onShortcut(event);
		} else if (key === "Escape") {
			event.stopPropagation();
			box.focus();
		}
	}
	function onShortcut(event) {
		const { key, target } = event;
		if (STEPS.has(key) && !target.closest(".sash")) {
			step(STEPS.get(key));
		} else if (
			current !== ALL &&
			!chooseByKey(find(), store, event) &&
			LETTER.test(key)
		) {
			// A letter starts an own answer, and the field gets it.
			form.focus();
		}
	}

	return {
		paint,
		show,
		/** Without questions that wait, the tab closes by itself. */
		settle() {
			if (store.waiting().length === 0 && tab.isOpen()) {
				tab.close();
			}
		},
	};
}
