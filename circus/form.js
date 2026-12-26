import { buildResponse, isAnswered } from "./questions.js";

export function create(tag, properties = {}, ...children) {
	const element = Object.assign(document.createElement(tag), properties);
	element.append(...children.filter(Boolean));
	return element;
}

/**
 * isNew: the form asks for attention. state: { sending, error } of the last answer. send(response) gives the response
 * to the agent.
 */
export function createForm(request, { isNew, state, send }) {
	const { sending = false, error = "" } = state;
	const { requestId, title, background, questions } = request;
	const parts = questions.map((question, index) =>
		createQuestion(question, `${requestId}/${index}`)
	);
	const alert = create("div", { role: "alert", textContent: error });
	const submit = create("button", { type: "submit", className: "mainbtn" });
	const form = create(
		"form",
		{ className: isNew ? "ask ask-user" : "ask ask-user ask-user-seen" },
		createHeader(title, background),
		create(
			"fieldset",
			{ disabled: sending },
			create(
				"div",
				{ className: "ask-user-questions" },
				...parts.map(({ element }) => element)
			)
		),
		alert,
		create(
			"div",
			{ className: "ask-actions" },
			submit,
			create("button", {
				type: "button",
				className: "minibtn",
				textContent: "Dismiss",
				title: "Tell the agent that you do not answer",
				disabled: sending,
				onclick: () => send({ kind: "cancel" }),
			})
		)
	);
	form.setAttribute("aria-label", title || "The agent asks");

	function paintSubmit() {
		const count = parts.filter(({ read }) => isAnswered(read())).length;
		const partly = count > 0 && count < parts.length;
		submit.disabled = sending;
		submit.textContent = partly
			? `Send ${count} of ${parts.length} answers`
			: "Send";
		if (sending) {
			submit.textContent = "Sending…";
		}
	}
	function sendAnswer() {
		const filled = parts.map(({ read }) => read());
		if (filled.some(isAnswered)) {
			send(buildResponse(request, filled));
			return;
		}
		alert.textContent = "Choose an option or write an answer.";
	}
	// Enter goes to the next question without an answer. It sends when there is none.
	function goOn() {
		const next = parts.find(({ read }) => !isAnswered(read()));
		if (next && parts.length > 1) {
			next.focus();
		} else {
			sendAnswer();
		}
	}
	form.addEventListener("input", ({ isTrusted }) => {
		// Circus also sends this event when it puts back what the user typed.
		if (isTrusted) {
			alert.textContent = "";
		}
		paintSubmit();
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		sendAnswer();
	});
	form.addEventListener("keydown", (event) => {
		// Tab and Escape have another meaning for the chat.
		if (event.key === "Tab" || event.key === "Escape") {
			event.stopPropagation();
		}
		if (event.key === "Escape") {
			document.activeElement.blur();
		}
		if (isEnter(event)) {
			event.preventDefault();
			goOn();
		}
	});
	paintSubmit();
	return form;
}

function createHeader(title, background) {
	if (!(title || background)) {
		return;
	}
	return create(
		"div",
		{},
		title && create("strong", { textContent: title }),
		background &&
			create("div", {
				className: "ask-user-note",
				textContent: "The agent works on while you decide.",
			})
	);
}

/** Shift+Enter starts a new line, and a button has its own Enter. */
const isEnter = ({ key, shiftKey, isComposing, target }) =>
	key === "Enter" && !shiftKey && !isComposing && target.tagName !== "BUTTON";

/** Circus keeps what the user put into a field with a name. */
function createQuestion({ prompt, context, type, options }, name) {
	const text = create("textarea", {
		name: `${name}/text`,
		rows: 1,
		placeholder: options.length
			? "Your own answer, or a note to your choice…"
			: "Your answer…",
	});
	text.setAttribute("aria-label", `Answer to: ${prompt}`);
	const choices = options.map((_option, index) =>
		create("input", {
			type: type === "multi" ? "checkbox" : "radio",
			name,
			value: String(index),
		})
	);
	const element = create(
		"fieldset",
		{},
		create("legend", { textContent: prompt }),
		context && create("pre", { textContent: context }),
		options.length > 0 &&
			create(
				"div",
				{ className: "ask-user-options" },
				...options.map((option, index) => createOption(option, choices[index]))
			),
		text
	);
	return {
		element,
		focus: () => (choices[0] ?? text).focus(),
		read: () => ({
			values: options
				.filter((_, index) => choices[index].checked)
				.map(({ value }) => value),
			text: text.value,
		}),
	};
}

function createOption({ label, description, recommended }, choice) {
	return create(
		"label",
		{},
		choice,
		create(
			"span",
			{ textContent: label },
			recommended &&
				create("span", {
					className: "ask-user-note",
					textContent: " · recommended",
				})
		),
		description &&
			create("span", { className: "ask-user-note", textContent: description })
	);
}
