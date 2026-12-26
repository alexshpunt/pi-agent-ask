import { button, create, drawing } from "./dom.js";

/** A number, a tick or a dash in front of a row. */
export const leadOf = (kit, content) =>
	content === "tick"
		? drawing(kit.textIcon("tick"))
		: create("small", { className: "ask-key", textContent: content });

function paintRow(kit, row, isPicked, index) {
	if (row.getAttribute("aria-checked") !== String(isPicked)) {
		row.setAttribute("aria-checked", isPicked);
		row.firstElementChild.replaceWith(
			leadOf(kit, isPicked ? "tick" : String(index + 1))
		);
	}
}

function placeholderOf({ skip, picked }, hasOptions) {
	if (skip) {
		return "Why not (optional)…";
	}
	if (picked.length > 0) {
		return "Add a note…";
	}
	return hasOptions ? "Or your own answer…" : "Your answer…";
}

/** One question with its options and the field for an own answer. aside: next to the question. actions: below the field. */
export function createForm(question, { kit, store, aside = [], actions }) {
	const { prompt, multi, options } = question;
	const rows = options.map(
		({ value, label, description, recommended }, index) => {
			const facts = [description, recommended && "Recommended"];
			const row = button("view-row ask-row", "", () =>
				store.pick(question, index)
			);
			row.setAttribute("role", multi ? "checkbox" : "radio");
			row.append(
				leadOf(kit, String(index + 1)),
				create("span", { textContent: label }),
				create("small", { textContent: facts.filter(Boolean).join(" · ") })
			);
			return { row, value, index };
		}
	);
	const list = create(
		"div",
		{ className: "ask-options" },
		...rows.map(({ row }) => row)
	);
	list.setAttribute("role", multi ? "group" : "radiogroup");
	const field = kit.answerField((change) => store.change(question, change));
	const head = create(
		"div",
		{ className: "ask-head" },
		create("strong", { textContent: prompt }),
		...(multi ? [create("small", { textContent: "Choose any" })] : []),
		...aside
	);
	const skip = button(
		"minibtn",
		"Not needed",
		() => store.skip(question),
		"Not needed (0)"
	);
	const box = create(
		"section",
		{ className: "ask" },
		head,
		...(rows.length > 0 ? [list] : []),
		field.element,
		create("div", { className: "ask-actions" }, ...actions, skip)
	);

	function paint() {
		const answer = store.answerOf(question);
		for (const { row, value, index } of rows) {
			paintRow(kit, row, answer.picked.includes(value), index);
		}
		skip.setAttribute("aria-pressed", answer.skip);
		field.paint({
			text: answer.text,
			files: answer.files,
			placeholder: placeholderOf(answer, rows.length > 0),
		});
	}
	paint();
	return { box, paint, focus: field.focus };
}

/** Chooses with 1–9 and 0. Returns whether the key did something. */
export function chooseByKey(
	question,
	store,
	{ key, ctrlKey, altKey, metaKey }
) {
	if (ctrlKey || altKey || metaKey) {
		return false;
	}
	if (key === "0") {
		store.skip(question);
		return true;
	}
	if (!question.options[key - 1]) {
		return false;
	}
	store.pick(question, key - 1);
	return true;
}

/** The answers stay in the form. */
export function createFault(message, retry) {
	const fault = create(
		"div",
		{ className: "launch-error" },
		create("strong", { textContent: "The answers were not sent" }),
		create("span", { textContent: message }),
		button("minibtn", "Try again", retry)
	);
	fault.setAttribute("role", "alert");
	return fault;
}
