import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	appendAskHistoryCompletion,
	appendAskHistoryRequest,
} from "./ask-history.ts";
import { appendAskPayload } from "./ask-payload-store.ts";
import {
	ASK_BACKGROUND_ONLY_TOOL_DESCRIPTION,
	ASK_TOOL_DESCRIPTION,
	invalidPayloadResponse,
	nonInteractiveResponse,
	renderAskToolCall,
	renderAskToolResult,
	successfulResponse,
	validateParams,
} from "./ask-tool-helpers.ts";
import type { BackgroundAskRuntime } from "./background-ask.ts";
import { AskQueuedSchema } from "./background-ask-state.ts";
import { getAskConfigStore } from "./config/store.ts";
import {
	type FileContextSources,
	resolveContextFiles,
} from "./context-files.ts";
import {
	connectExternalAskUi,
	ExternalAskLeft,
	ExternalAskUnavailable,
	runExternalAskFlow,
} from "./external-ui.ts";
import { reserveUserWait } from "./herdr-wait-state.ts";
import { runInboxForeground } from "./inbox-foreground.ts";
import type { InboxMirror } from "./inbox-mirror.ts";
import type { RemoteAskRuntime } from "./remote-ask.ts";
import { AskOutputSchema, toAskOutput } from "./result-schema.ts";
import { AskBackgroundOnlyParamsSchema, AskParamsSchema } from "./schema.ts";
import { prepareAskParams } from "./state/normalize.ts";
import type { AskParams, AskState, AskValidationIssue } from "./types.ts";
import { runAskFlow } from "./ui/controller.ts";

export function registerAskTool(
	pi: ExtensionAPI,
	remoteAsk?: RemoteAskRuntime,
	backgroundAsk?: BackgroundAskRuntime,
	isBackgroundOnly: () => boolean = () => false,
	inbox?: InboxMirror
) {
	const backgroundOnly = isBackgroundOnly();
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description: backgroundOnly
			? ASK_BACKGROUND_ONLY_TOOL_DESCRIPTION
			: ASK_TOOL_DESCRIPTION,
		promptSnippet:
			"Ask the user for what you cannot find yourself: missing facts, preferences, decisions",
		parameters: backgroundOnly
			? AskBackgroundOnlyParamsSchema
			: AskParamsSchema,
		outputSchema: Type.Union([AskOutputSchema, AskQueuedSchema]),
		prepareArguments: (args) => prepareAskParams(args) as AskParams,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			executeAskTool(
				pi,
				toolCallId,
				params as AskParams,
				signal,
				onUpdate,
				ctx,
				remoteAsk,
				backgroundAsk,
				isBackgroundOnly,
				inbox
			),
		renderCall: renderAskToolCall,
		renderResult: renderAskToolResult,
	});
}

async function executeNonTuiAsk(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionContext,
	{ params, state, contextSources }: PreparedAsk,
	toolCallId: string,
	signal: AbortSignal | undefined,
	runtime?: RemoteAskRuntime
) {
	const provider =
		!params.background && runtime
			? connectExternalAskUi(pi.events, ctx.mode, toolCallId)
			: undefined;
	if (!(provider && runtime)) {
		return nonInteractiveResponse(state);
	}
	try {
		const result = await runExternalAskFlow({
			provider,
			runtime,
			state,
			contextSources,
			toolCallId,
			signal,
		});
		if (result.cancelled) {
			ctx.abort();
		}
		return successfulResponse(result);
	} catch (error) {
		if (error instanceof ExternalAskUnavailable) {
			return nonInteractiveResponse(state);
		}
		throw error;
	}
}

interface PreparedAsk {
	backgroundOnly: boolean;
	contextSources?: FileContextSources;
	params: AskParams;
	state: AskState;
}

/**
 * Resolve context files and validate a form with the user's config, as `ask_user` does before recording it.
 * `isBackgroundOnly` is read after the asynchronous steps, so a mode switch meanwhile still applies.
 */
export async function prepareAsk(
	input: AskParams,
	isBackgroundOnly: () => boolean
): Promise<
	| ({ ok: true } & PreparedAsk)
	| { issues: AskValidationIssue[]; ok: false; params: AskParams }
> {
	const resolved = await resolveContextFiles(input);
	if (!resolved.ok) {
		return { ok: false, params: input, issues: resolved.issues };
	}
	const config = await getAskConfigStore().getConfig();
	const backgroundOnly = isBackgroundOnly();
	const params = backgroundOnly
		? { ...resolved.params, background: true }
		: resolved.params;
	const validation = validateParams(params, {
		presentSingleAsMulti: config.behaviour.presentSingleAsMulti,
	});
	return validation.ok
		? {
				ok: true,
				backgroundOnly,
				contextSources: resolved.contextSources.length
					? resolved.contextSources
					: undefined,
				params,
				state: validation.state,
			}
		: { ok: false, params, issues: validation.issues };
}

/** Whether the queue must keep presenting single-choice questions as multi-choice after recovery. */
export function presentsSingleAsMulti(state: AskState): boolean {
	return state.questions.some((question) => question.presentedType === "multi");
}

async function executeAskTool(
	pi: Pick<ExtensionAPI, "appendEntry" | "events">,
	toolCallId: string,
	input: AskParams,
	signal: AbortSignal | undefined,
	_onUpdate: unknown,
	ctx: ExtensionContext,
	remoteAsk?: RemoteAskRuntime,
	backgroundAsk?: BackgroundAskRuntime,
	isBackgroundOnly: () => boolean = () => false,
	inbox?: InboxMirror
) {
	// A foreground call holds an already blocked status from the moment the tool starts, not after loading its contexts and
	// settings: a queued form that is answered in between would otherwise let the status drop to idle for a moment.
	const endBlocked =
		ctx.mode === "tui" && !input.background && !isBackgroundOnly()
			? reserveUserWait(pi.events)
			: undefined;
	try {
		return await executeValidatedAsk(
			pi,
			toolCallId,
			input,
			signal,
			ctx,
			remoteAsk,
			backgroundAsk,
			isBackgroundOnly,
			inbox
		);
	} finally {
		endBlocked?.();
	}
}

async function executeValidatedAsk(
	pi: Pick<ExtensionAPI, "appendEntry" | "events">,
	toolCallId: string,
	input: AskParams,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
	remoteAsk?: RemoteAskRuntime,
	backgroundAsk?: BackgroundAskRuntime,
	isBackgroundOnly: () => boolean = () => false,
	inbox?: InboxMirror
) {
	const validation = await prepareAsk(input, isBackgroundOnly);
	if (!validation.ok) {
		return invalidPayloadResponse(validation.params, validation.issues);
	}
	const { params } = validation;
	appendAskPayload(pi, {
		params,
		source: "tool",
		sourceEntryId: toolCallId,
	});
	const requestId = appendAskHistoryRequest(
		pi,
		toolCallId,
		validation.state,
		Boolean(params.background)
	);
	try {
		return await executeRecordedAsk(
			pi,
			requestId,
			toolCallId,
			validation,
			signal,
			ctx,
			remoteAsk,
			backgroundAsk,
			inbox
		);
	} catch (error) {
		if (error instanceof ExternalAskLeft) {
			throw error;
		}
		appendAskHistoryCompletion(pi, {
			requestId,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

async function executeRecordedAsk(
	pi: Pick<ExtensionAPI, "appendEntry" | "events">,
	requestId: string,
	toolCallId: string,
	prepared: PreparedAsk,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
	remoteAsk?: RemoteAskRuntime,
	backgroundAsk?: BackgroundAskRuntime,
	inbox?: InboxMirror
) {
	const { backgroundOnly, contextSources, params, state } = prepared;
	// A background ask is queued where the queue can show it: the TUI, or a connected GUI v2 (LPT-2300).
	if (
		params.background &&
		backgroundAsk &&
		(ctx.mode === "tui" || backgroundAsk.canPresent(ctx))
	) {
		const receipt = backgroundAsk.enqueue(
			requestId,
			params,
			ctx,
			presentsSingleAsMulti(state),
			toolCallId,
			undefined,
			contextSources
		);
		return {
			content: [
				{
					type: "text" as const,
					text: `Queued ask_user [${receipt.requestId}]. ${receipt.pendingRequests} form(s) pending. This is not an answer. The answer arrives later as a background-answer message${backgroundOnly ? "" : " or from wait_for_answers"}.`,
				},
			],
			details: receipt,
			structuredContent: receipt,
		};
	}
	if (ctx.mode !== "tui") {
		const response = await executeNonTuiAsk(
			pi,
			ctx,
			prepared,
			toolCallId,
			signal,
			remoteAsk
		);
		return recordResponse(pi, requestId, response);
	}
	if (params.background) {
		throw new Error("Background question queue is unavailable.");
	}
	const result = await runInboxForeground({
		inbox,
		events: pi.events,
		remote: remoteAsk,
		state,
		toolCallId,
		signal,
		run: (formSignal) =>
			runAskFlow(ctx, params, {
				signal: formSignal,
				remote: remoteAsk
					? { runtime: remoteAsk, source: "tool", toolCallId }
					: undefined,
				herdrEvents: pi.events,
			}),
	});
	return recordResponse(pi, requestId, successfulResponse(result));
}

function recordResponse(
	pi: Pick<ExtensionAPI, "appendEntry">,
	requestId: string,
	response:
		| ReturnType<typeof successfulResponse>
		| ReturnType<typeof invalidPayloadResponse>
		| ReturnType<typeof nonInteractiveResponse>
) {
	const result = { ...response.details, requestId };
	appendAskHistoryCompletion(pi, { requestId, result });
	return {
		...response,
		content: response.content.map((item, index) =>
			item.type === "text" && index === 0
				? {
						...item,
						text: `ask_user [${requestId}]\n${item.text}`,
					}
				: item
		),
		details: result,
		structuredContent: toAskOutput(result),
	};
}
