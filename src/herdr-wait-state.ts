import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { reportQuestionWait } from "./program-status.ts";

type AskEvents = Pick<ExtensionAPI["events"], "emit">;

interface WaitState {
	owners: Map<symbol, string>;
	/** Whether `herdr:blocked` currently says active. */
	published: boolean;
	/** Foreground calls that are preparing their form: they keep an already blocked status through a handoff. */
	reservations: number;
}

const states = new WeakMap<AskEvents, WaitState>();

function stateOf(events: AskEvents): WaitState {
	let state = states.get(events);
	if (!state) {
		state = { owners: new Map(), reservations: 0, published: false };
		states.set(events, state);
	}
	return state;
}

function forgetWhenIdle(events: AskEvents, state: WaitState): void {
	if (!(state.owners.size || state.reservations)) {
		states.delete(events);
	}
}

/** Keep status blocked until every visible question surface and explicit wait ends. */
export function beginUserWait(
	events: AskEvents | undefined,
	label: string
): () => void {
	if (!events) {
		return () => undefined;
	}
	const state = stateOf(events);
	const owner = Symbol("ask wait");
	state.owners.set(owner, label);
	if (state.owners.size === 1) {
		publish(events, state);
	}
	return () => {
		if (!state.owners.delete(owner)) {
			return;
		}
		if (!state.owners.size) {
			publish(events, state);
		}
		forgetWhenIdle(events, state);
	};
}

/**
 * Mark a foreground call that has started but cannot show its form yet, such as while it loads its context files.
 * It publishes nothing by itself, so a call that fails validation leaves no status behind. While Herdr is already
 * blocked by another owner, the reservation keeps it blocked if that owner leaves before this call takes its place;
 * the call then starts its own wait with `beginUserWait` and releases the reservation when it ends.
 */
export function reserveUserWait(events: AskEvents | undefined): () => void {
	if (!events) {
		return () => undefined;
	}
	const state = stateOf(events);
	state.reservations += 1;
	let released = false;
	return () => {
		if (released) {
			return;
		}
		released = true;
		state.reservations -= 1;
		if (!state.owners.size) {
			publish(events, state);
		}
		forgetWhenIdle(events, state);
	};
}

function publish(events: AskEvents, state: WaitState): void {
	const label = [...state.owners.values()].at(-1);
	if (label === undefined) {
		if (!state.published || state.reservations > 0) {
			return;
		}
		state.published = false;
		reportQuestionWait(events, undefined);
		emit(events, { active: false });
		return;
	}
	reportQuestionWait(events, label);
	if (state.published) {
		return;
	}
	state.published = true;
	emit(events, { active: true, label });
}

function emit(events: AskEvents, payload: object): void {
	try {
		events.emit("herdr:blocked", payload);
	} catch {
		// Status reporting must not change question or wait results.
	}
}
