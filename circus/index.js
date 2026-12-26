import { create, createForm } from "./form.js";
import { COMPLETION, findOpenRequests, REQUEST } from "./questions.js";
import { styles } from "./styles.js";

/** The agent has the answer at once. If its outcome is not in the session after this time, the agent refused it. */
const OUTCOME_MS = 10_000;

/** Shows a form above the message field for each open question of `ask_user`. */
// biome-ignore lint/style/noDefaultExport: Circus calls the default export.
export default function askUser(circus) {
	// What happens with the answer of a request: { sending, error }.
	const states = new Map();
	const seen = new Set();
	let shown;
	const view = circus.addView("end-of-chat", draw);
	circus.on("entries", update);

	function findOpen() {
		return findOpenRequests(
			circus.chat.entries(REQUEST),
			circus.chat.entries(COMPLETION)
		);
	}
	function describe(open) {
		return JSON.stringify(
			open.map(({ requestId }) => [requestId, states.get(requestId)])
		);
	}
	// A new form asks for attention, so the view draws again only for a change that the user can see.
	function update() {
		if (describe(findOpen()) !== shown) {
			view.update();
		}
	}
	function draw(box) {
		const open = findOpen();
		shown = describe(open);
		if (!open.length) {
			return;
		}
		const forms = create("div", { className: "ask-user-forms" });
		box.append(create("style", { textContent: styles }), forms);
		for (const request of open) {
			const { requestId } = request;
			forms.append(
				createForm(request, {
					isNew: !seen.has(requestId),
					state: states.get(requestId) ?? {},
					send: (response) => send(requestId, response),
				})
			);
			seen.add(requestId);
		}
	}
	function setState(requestId, state) {
		states.set(requestId, state);
		update();
	}
	async function send(requestId, response) {
		const sending = { sending: true };
		setState(requestId, sending);
		try {
			await circus.chat.send("ask:answer", { requestId, response });
		} catch (error) {
			setState(requestId, { error: `Not sent: ${error.message}` });
			return;
		}
		setTimeout(() => {
			if (states.get(requestId) === sending) {
				setState(requestId, {
					error: "The agent did not take the answer. Send it again.",
				});
			}
		}, OUTCOME_MS);
	}
}
