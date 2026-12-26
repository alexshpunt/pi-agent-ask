export function create(tag, properties = {}, ...children) {
	const node = Object.assign(document.createElement(tag), properties);
	node.append(...children);
	return node;
}

/** title: also the name for a button without a text. */
export function button(className, text, run, title) {
	const node = create("button", {
		type: "button",
		className,
		textContent: text,
	});
	if (title) {
		node.title = title;
		node.setAttribute("aria-label", text || title);
	}
	node.addEventListener("click", run);
	return node;
}

/** drawing: the markup of an icon of Circus. */
export const drawing = (markup) =>
	document.createRange().createContextualFragment(markup);

export const count = (number, word) =>
	`${number} ${word}${number === 1 ? "" : "s"}`;
