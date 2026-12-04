import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Terminal,
	TuiAltScreen,
	VStack,
} from "@earendil-works/pi-tui";
import type { AskResult } from "../src/types.ts";
import { showPersistentAsk } from "../src/ui/persistent-ask.ts";

class SelectionTui extends TuiAltScreen {
	paint(): void {
		this.doRender();
	}
}

const nothing = () => undefined;
const ip = "192.0.2.10";
const prompt = `Use ${ip} here`;
const result: AskResult = { cancelled: false, answers: {}, questions: [] };

test("dragging question text with the ordinary editor focused highlights and copies it", async () => {
	let input: (data: string) => void = nothing;
	let copied: string | undefined;
	const terminal = {
		columns: 80,
		rows: 24,
		kittyProtocolActive: false,
		start(onInput) {
			input = onInput;
		},
		stop: nothing,
		drainInput: async () => undefined,
		write: nothing,
		moveBy: nothing,
		hideCursor: nothing,
		showCursor: nothing,
		clearLine: nothing,
		clearFromCursor: nothing,
		clearScreen: nothing,
		setTitle: nothing,
		setProgress: nothing,
		setProgramStatus: nothing,
	} satisfies Terminal & { setProgramStatus: () => void };
	const tui = new SelectionTui(terminal, false, undefined, {
		copySelection(text) {
			copied = text;
			return Promise.resolve(true);
		},
	});
	const root = new VStack();
	const editor = { render: () => ["Message draft"], invalidate: nothing };
	root.addChild(editor);
	tui.setLayoutRoot(root);
	tui.setFocus(editor);
	tui.start();

	const theme = { fg: (_color: string, text: string) => text };
	type Ui = ExtensionContext["ui"];
	let widget: Component | undefined;
	let finish: () => void = nothing;
	const ui = {
		setWidget(_key: string, factory?: () => Component) {
			if (widget) {
				root.removeChild(widget);
			}
			widget = factory?.();
			if (widget) {
				root.addChild(widget);
			}
		},
		onTerminalInput: tui.addInputListener.bind(tui),
		custom(
			factory: Parameters<Ui["custom"]>[0],
			options: Parameters<Ui["custom"]>[1]
		) {
			return new Promise<AskResult>((resolve) => {
				const panel = factory(tui, theme as never, {} as never, nothing);
				const overlayOptions = options?.overlayOptions;
				const overlay = tui.showOverlay(
					panel as Component,
					typeof overlayOptions === "function"
						? overlayOptions()
						: overlayOptions
				);
				options?.onHandle?.(overlay);
				finish = () => {
					overlay.hide();
					resolve(result);
				};
			});
		},
	};
	const open = showPersistentAsk(
		{ ui } as never,
		() => ({
			render: () => [`\u001b[38;2;32;40;56m${prompt}\u001b[39m`],
			invalidate: nothing,
		}),
		{ hidden: false, onHandle: nothing }
	);
	try {
		await setImmediate();
		assert(widget, "the background question is mounted");
		input("\u001bq");
		assert.equal(tui.getFocusedComponent(), editor);
		tui.paint();

		const row = tui
			.getScreenLines()
			.findIndex((line) => stripVTControlCharacters(line).includes(prompt));
		assert(row >= 0, "the prompt is visible");
		const x = prompt.indexOf(ip) + 1;
		const end = x + ip.length - 1;
		const y = row + 1;
		input(`\u001b[<0;${x};${y}M`);
		input(`\u001b[<32;${end};${y}M`);
		tui.paint();
		assert(
			tui.getScreenLines()[row].includes(`\u001b[7m${ip}`),
			"Pi paints the selected address in reverse video during the drag"
		);
		input(`\u001b[<0;${end};${y}m`);
		assert.equal(copied, ip);
		assert.equal(
			tui.getFocusedComponent(),
			editor,
			"dragging must not focus the panel"
		);

		input(`\u001b[<0;${x};${y}M`);
		input(`\u001b[<0;${x};${y}m`);
		assert.notEqual(
			tui.getFocusedComponent(),
			editor,
			"clicking still focuses the panel"
		);
	} finally {
		finish();
		tui.stop();
		await open;
	}
});
