import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** Circus emits this in Pi when it starts, and when the user switches one of its extensions. */
const CIRCUS_SWITCH_EVENT = "circus:switch";

/** The extension of Circus that draws the `question` blocks and tells each agent their syntax. */
const SwitchSchema = Type.Object({
	name: Type.Literal("questions"),
	on: Type.Boolean(),
});

/**
 * Refuses `ask_user` while Circus shows the questions that stand in the answers of the agent. The call is refused before
 * it runs, so the history of the questions gets none that the user never saw.
 */
export function registerCircus(pi: Pick<ExtensionAPI, "events" | "on">): void {
	let asksInAnswer = false;
	const stop = pi.events.on(CIRCUS_SWITCH_EVENT, (data) => {
		if (Value.Check(SwitchSchema, data)) {
			asksInAnswer = data.on;
		}
	});
	pi.on("tool_call", (event) =>
		asksInAnswer && event.toolName === "ask_user"
			? {
					block: true,
					reason:
						"The user did not see this question. In Circus, write it in your answer as a `question` block. If you can go on without the answer, use `question background`.",
				}
			: undefined
	);
	pi.on("session_shutdown", stop);
}
