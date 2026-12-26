import type { GuiAskQuestion } from "./context-files.ts";

/**
 * How the background queue reaches a GUI (LPT-2300). The queue's runtime owns the forms, their journal, waits and answer
 * delivery; a presenter only shows them. The GUI v2 bridge (`gui-bridge.ts`) and Circus (`circus-forms.ts`) implement it. A
 * TUI session never has a presenter, so nothing here changes how the TUI queue behaves.
 */

/** One queued form as the GUI shows it. */
export interface GuiQueuedForm {
	/** The GUI's last saved draft (an opaque JSON value owned by the form), restored from the journal. */
	draft?: unknown;
	/** The id the answer path uses (`pi-agent-ask:submit`): the remote runtime's flow id. */
	flowId: string;
	/** The form saved a draft; the runtime journals it so that it survives a restart of Pi. */
	onDraft(draft: unknown): void;
	questions: GuiAskQuestion[];
	/** The queue's request id (the one in the receipt and in the journal). */
	requestId: string;
	title?: string;
	toolCallId: string;
}

export interface GuiQueueListener {
	/** The view put the queue aside (true) or resumed it (false). */
	onAside(aside: boolean): void;
	/** The channel is up (again): every pending form must be presented. */
	onConnected(): void;
	/** Pi queued a real composer prompt during this wait. */
	onUserMessage(waitId: string): void;
}

export interface GuiQueuePresenter {
	/** True while the authenticated channel to the GUI is up. */
	readonly connected: boolean;
	/** Subscribe to the GUI's requests and to the channel coming up; returns the function that stops it. */
	listen(listener: GuiQueueListener): () => void;
	/** Show a queued form. A form that is already shown is left as it is. */
	present(form: GuiQueuedForm): void;
	/** The queue is put aside (true) or resumed (false): forms stay, only their place at the surface changes. */
	setAside(aside: boolean): void;
	/** Advertise the exact answer wait; undefined when not waiting. */
	setWait(waitId: string | undefined): void;
	/** Remove forms without an outcome: the branch changed or the runtime was disposed. Their journal is untouched. */
	withdraw(flowIds: readonly string[]): void;
}
