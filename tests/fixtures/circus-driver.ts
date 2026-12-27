import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Takes the part of Circus: sends the switches in `CIRCUS_SWITCHES` when the session starts. */
// biome-ignore lint/style/noDefaultExport: Pi loads extension fixtures through a default factory.
export default function circusDriver(pi: ExtensionAPI): void {
	pi.on("session_start", () => {
		for (const event of JSON.parse(process.env.CIRCUS_SWITCHES ?? "[]")) {
			pi.events.emit("circus:switch", event);
		}
	});
}
