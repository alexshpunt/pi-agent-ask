# Integration events

`pi-agent-ask` exposes local `pi.events` events for trusted extensions in the same Pi process. It does not expose a network API or automate terminal keystrokes.

Ask-specific integration channels use the `pi-agent-ask` prefix; the shared agent metadata events below are an exception. Old `@eko24ive/pi-ask:*` listeners must be updated; there are no aliases.

## Open forms metadata

`agent:open-forms` publishes a full snapshot `{ version: 1, forms: [...] }` on logical changes, including an empty array after the last form closes. Send `agent:open-forms:request` with `{ version: 1 }` to request the current snapshot. Synchronous changes are coalesced; requests receive an immediate snapshot. Each form contains `flowId`, `title`, `questions` (count), `background` and `createdAt` (UTC ISO 8601). Forms are ordered by creation time, then flow ID. Queued forms are included even when hidden or not yet presented; a presenter for a queued form is not a second form. Existing queue recovery restores queued forms; foreground recovery follows the existing TUI resume rules.

The title is the explicit title, or the first prompt if blank, or `Question`. Whitespace and control characters are collapsed to spaces, and the result is limited to 120 Unicode code points. Titles can therefore disclose part of a prompt to local event consumers and Herdr metadata readers. The snapshot contains no options, context, answers or drafts. This event describes forms; it does not guarantee a queued form has an active remote submit surface. Submission uses the existing channels. Herdr label publication is owned by pi-agent-ide, not this extension.

**Known limitation:** queued forms identify their remote flow as `tool:${toolCallId ?? requestId}`. If an extension enqueues several forms under the same tool call, those forms share a flow ID: the remote runtime can overwrite a flow, and this snapshot contains only one row for that ID until all matching queued forms close. Consumers cannot distinguish or independently target those forms by this metadata.

## Pending work identity

The synchronous `agent:pending-work` version 1 request accepts additional metadata such as `purpose`. Each open question contributes its existing pending-work report and, when its identity is unambiguous, an optional `flowId` matching its open-form identity. Consumers may ignore the field. Missing identities and IDs shared by multiple pending forms are omitted rather than pointing to another form. The ID contains no question text, answers or drafts. This does not change delivery or guarantee that a remote submit surface is active.

## External UI negotiation

Foreground `ask_user` outside TUI mode emits `pi-agent-ask:external-ui` once per call, after validation and context-file loading. This synchronous event lets a connected bridge offer a UI:

```ts
type ExternalAskConnection = {
  version: 1;
  mode: ExtensionContext["mode"];
  toolCallId: string;
  connect(provider: ExternalAskProvider): boolean;
};

type ExternalAskProvider = {
  version: 1;
  id: string;
  /** Several forms can be open together. Otherwise a form waits until the one before it closes. */
  concurrent?: boolean;
  /** The process is about to end and the UI takes the answer later. Then an abort leaves the question open. */
  isLeaving?(): boolean;
  open(request: ExternalAskRequest): Promise<unknown>;
};

type ExternalAskRequest = {
  version: 1;
  flowId: string;
  toolCallId: string;
  title?: string;
  questions: AskQuestion[];
  signal: AbortSignal;
};
```

The bridge must check its host's connection and capabilities before calling `connect`. The first valid provider wins. Unsupported versions, another provider, and connections made after the listener returns are rejected. Environment variables alone are not a connection. Without a provider, the tool returns its normal cancelled non-TUI fallback.

TUI and non-TUI background calls do not emit this event. Background questions and settings remain TUI-only. No browser UI is bundled.

`open` receives cloned, normalized questions. Context files have become text; types reflect `presentSingleAsMulti`. Keep `flowId` and `toolCallId` for correlation. Resolve with an explicit `RemoteAskResponse` as defined below. The original tool call waits; labels, indices, and result semantics are computed locally.

Listen to `signal` and close the UI/transport when it aborts. It aborts after an answer, cancellation, operation abort, or failure, including completion by another local submitter. Reject on disconnection or UI failure rather than inventing a cancellation. An invalid response or no response is a tool error. Late responses are ignored; late submit-channel requests receive `flow_not_found`. Terminal paths dispose the active flow and provider resources.

```ts
pi.events.on("pi-agent-ask:external-ui", (data) => {
  const connection = data as ExternalAskConnection;
  if (connection.version !== 1 || !host.isConnected()) return;
  connection.connect({
    version: 1,
    id: "my-host",
    open: (request) => host.ask(request),
  });
});
```

`host` is the bridge's transport, not a Pi API. The public types are in `src/external-ui.ts`. This API carries form data, not TUI components or keystrokes. External flows also use the lifecycle and submit channels below. UI failures dispose the flow without a completed answer event. Notifications and Herdr waiting status belong to the TUI surface.

## Background forms for other extensions

Another extension can put a form into the same background queue as `ask_user({ background: true })`, for example to let the user confirm something its own tool proposed. Emit `pi-agent-ask:enqueue` synchronously from a tool's `execute` and pass that tool's context and call ID:

```ts
type ExtensionAskRequest = {
  version: 1;
  owner: string; // your extension's name; returned in the answered event
  ctx: ExtensionContext; // the calling tool's context
  toolCallId: string; // the calling tool call; the answer card is linked to it
  params: { title?: string; questions: AskQuestionInput[] }; // ask_user input without `background`
  respond(receipt: Promise<ExtensionAskReceipt>): boolean;
};

type ExtensionAskReceipt =
  | { status: "queued"; requestId: string; questionIds: string[]; pendingRequests: number }
  | { status: "invalid"; issues: Array<{ path: string; message: string }> }
  | { status: "unavailable"; message: string }; // not TUI mode
```

```ts
let receipt: Promise<ExtensionAskReceipt> | undefined;
pi.events.emit("pi-agent-ask:enqueue", {
  version: 1,
  owner: "my-extension",
  ctx,
  toolCallId,
  params: { title: "Confirm", questions },
  respond: (candidate) => !receipt && Boolean((receipt = candidate)),
});
if (!receipt) {
  // pi-agent-ask is not loaded, or its version has no enqueue API.
}
```

The request is validated, recorded in the history journal and queued exactly like a background `ask_user` call, including recovery after reload. Context files are loaded the same way. `requestExtensionAsk()` in `src/extension-ask.ts` wraps this handshake.

When any background form completes, `pi-agent-ask:answered` is emitted before the answer reaches the agent:

```ts
type ExtensionAskAnsweredEvent = {
  version: 1;
  requestId: string;
  owner?: string; // set for forms queued through pi-agent-ask:enqueue
  toolCallId?: string;
  result?: AskResult; // absent when the form failed
  error?: string;
  deliverQuietly(): void;
};
```

The agent still receives the answer as a normal background answer. By default a submitted answer wakes an idle agent, or extends its run when the answer arrives at the run's last turn. The owner can call `deliverQuietly()` from its listener when the answer needs no reaction: the answer then reaches the agent as context with its next turn, like a cancelled form, and the choice is saved with the completion. The call has no effect on forms without an owner. Filter on `owner` to handle only your own forms. A form recovered after reload keeps its owner, so the event arrives in the new runtime as well.

## Lifecycle channels

- `pi-agent-ask:started`: a validated form opens.
- `pi-agent-ask:completed`: a form resolves.

```ts
type RemoteAskStartedEvent = {
  version: 1;
  flowId: string;
  toolCallId?: string;
  source: "tool" | "ask:resume";
  title?: string;
  questions: AskQuestion[];
  createdAt: number;
};

type RemoteAskCompletedEvent = {
  version: 1;
  flowId: string;
  toolCallId?: string;
  source: "tool" | "ask:resume";
  result: AskResult;
  completedAt: number;
};
```

Use question IDs and option values from the started event. `ask:resume` identifies an interrupted tool form. Recommendation markers are presentation metadata and do not change answer values or labels.

## Submit channels

Submit to `pi-agent-ask:submit`; receive the acknowledgement on `pi-agent-ask:submit-result`.

```ts
type RemoteAskResponse =
  | {
      kind: "answer";
      answers: Record<string, {
        values?: string[];
        customText?: string;
        note?: string;
        optionNotes?: Record<string, string>;
      }>;
    }
  | { kind: "cancel" };

pi.events.emit("pi-agent-ask:submit", {
  version: 1,
  requestId: `bridge-${Date.now()}`,
  flowId,
  response: {
    kind: "answer",
    answers: { questionId: { values: ["option-value"] } },
  },
});
```

Question keys and selected values must exist in the started form. An answer replaces the current answer set rather than merging stale UI state. An answer submits the form. Labels and indices are recomputed locally. Notes and custom text follow the normal tool contract.

Cancel explicitly with `response: { kind: "cancel" }`. The extension never infers cancellation or approval from labels or button names.

```ts
type RemoteAskSubmitResultEvent =
  | { version: 1; requestId: string; flowId: string; ok: true }
  | {
      version: 1;
      requestId: string;
      flowId: string;
      ok: false;
      error: "flow_not_found" | "invalid_request" | "invalid_answer";
      message: string;
    };
```

Correlate responses with `requestId` and `flowId`. Do not assume ordering between `submit-result` and `completed`. An invalid submit leaves the form open so the UI can correct the response; an invalid resolved external-provider response is instead a tool error.

Third-party bridges own their UI policy and value mappings. They must use explicit values rather than ask the extension to infer approval semantics.

### Extended response

A bridge that carries the whole TUI form can also send, on the same `answer` response: `answers[id].customImages`, `noteImages` and `optionNoteImages` (`{ id, mimeType, data }` with base64 data), `skipped: string[]` (questions the user skipped on purpose; never treated as answers) and a final review `comment`. `types: { "<questionId>": "single" | "multi" }` is the type the user presented a question as (the TUI's type key): it is applied before the skips and the answers are validated, so the answer must fit the new type, and the result lists the requested `type` plus `presentedType` as in the TUI. A type equal to the current one and the type of a skipped question change nothing; an unknown question id or another value is an `invalid_answer`. A cancel can carry a `comment` too. Limits (`REMOTE_ASK_LIMITS` in `src/remote-ask.ts`): 64 Ki code units of text per editor, 5 images per editor, 8 MiB per image and 24 MiB per answer; PNG, JPEG, GIF or WebP. Anything over a limit is an `invalid_answer` and the form stays open.

## Private GUI bridge

When the Herdr GUI broker passes `PI_AGENT_ASK_BRIDGE` and `PI_AGENT_ASK_BRIDGE_TOKEN` (both are read once and removed from `process.env`), `src/gui-bridge.ts` dials the broker's private socket and, only while connected, offers the external provider `stereo-gui-v2` for foreground calls. It relays flows, revisioned drafts, paged long context, submit and cancel through the submit channels above, with one operation id per decision so a repeated request is acknowledged, never applied twice. Without the variables nothing runs. The wire contract, limits and recovery rules are in the pierdr repository, `docs/ask-user/ask-bridge-v1.md`.

## Verify locally

The real-Pi tests cover TUI submission, connected external calls, failures, and cleanup:

```bash
pnpm exec pi-test run -- node --test tests/integration/external-ui.test.ts
```

For a manual check, load this extension and a trusted test bridge. Listen for `pi-agent-ask:started`, display its normalized questions, and submit an explicit response. Verify both the returned answer and `pi-agent-ask:submit-result`. See [the tool contract](contract.md) for result semantics.
