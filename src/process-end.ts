const SIGNALS = ["SIGTERM", "SIGHUP"] as const;

/**
 * Tells whether this process is about to end. Pi aborts the turn before `session_shutdown`, and the abort alone looks
 * like a stop by the user.
 */
export type ProcessEnd = Pick<ProcessEndWatch, "dispose" | "isNear" | "watch">;

export class ProcessEndWatch {
	private signalled = false;
	private watching = false;
	private readonly onSignal = () => {
		this.signalled = true;
	};

	get isNear(): boolean {
		return this.signalled || process.stdin.readableEnded;
	}

	/** The handler of Pi starts the abort at once, so this one goes before it. */
	watch(): void {
		if (this.watching) {
			return;
		}
		this.watching = true;
		for (const signal of SIGNALS) {
			process.prependListener(signal, this.onSignal);
		}
	}

	dispose(): void {
		for (const signal of SIGNALS) {
			process.off(signal, this.onSignal);
		}
	}
}
