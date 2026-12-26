import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Does what the bridge and the window of Circus do: turns the form on, then answers or turns it off. */
// biome-ignore lint/style/noDefaultExport: Pi loads extension fixtures through a default factory.
export default function circusDriver(pi: ExtensionAPI): void {
	const switchForm = (on: boolean) =>
		pi.events.emit("circus:switch", { name: "ask-user", on });
	pi.on("session_start", () => switchForm(true));
	let title: unknown;
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "ask_user") {
			title = event.input.title;
			if (event.input.background) {
				// The answer comes during the wait that follows.
				return;
			}
		}
		const poll = setInterval(() => {
			const request = ctx.sessionManager
				.getEntries()
				.find(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === "ask:history-request"
				);
			if (request?.type !== "custom") {
				return;
			}
			clearInterval(poll);
			if (title === "off") {
				switchForm(false);
				return;
			}
			const { requestId } = request.data as { requestId: string };
			pi.events.emit("circus:data", {
				name: "ask-user",
				type: "ask:answer",
				data: {
					requestId,
					response: {
						kind: "answer",
						answers: { color: { values: ["blue"] } },
					},
				},
			});
		}, 50);
	});
}
