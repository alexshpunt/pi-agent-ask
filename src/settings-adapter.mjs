// Settings adapter for Herdr Settings (Pierdr settings service contract v1 plus amendment A2, docs/settings-service in
// the pierdr repository). The host runs this file with plain Node, so it imports nothing from the extension's sources.
// `test/settings-adapter.test.ts` checks every default and every rule against the extension's own code
// (src/config, src/constants/keymaps.ts): if the extension changes, that test fails here.
//
// Where the values live
//   global   <agent dir>/extensions/pi-agent-ask.json, schema version 5. Behaviour, keymaps and notifications.
//   project  <project>/.pi/extensions/pi-agent-ask.json. Only `behaviour.backgroundOnly` is read from it, and only
//            when the project is trusted, so it is the only row with a project scope.
//
// What differs from a generic key/value store
//   * The extension saves its whole config (every key). So "overridden" means "differs from the default", and a row
//     reset puts the default back (behaviour and notifications: the key is removed; keymaps must stay complete, so
//     the default shortcuts are written). Fields this adapter does not own are kept.
//   * A keymaps block must be complete and conflict-free or the extension ignores all of it. A change is checked
//     against the whole block, as `normalizeConfiguredKeymaps` does, and the block is saved complete.
//   * The running Pi reads the file again when it changes (src/config/store.ts), so most rows are live. The question
//     mode (`backgroundOnly`) and the history tools are applied when Pi starts, so they need /reload.
//   * Error messages never contain a key or a command; they name the action or the item number instead.
import path from "node:path";

const SCHEMA_VERSION = 5;
const CONTEXTS = ["global", "main", "editor", "noteEditor", "settingsModal"];

const DEFAULT_KEYMAPS = {
	global: { dismiss: ["ctrl+c"], settings: ["?"] },
	main: {
		confirm: ["enter"],
		cancel: ["esc"],
		changeQuestionType: ["t"],
		toggle: ["space"],
		nextTab: ["tab", "right"],
		previousTab: ["shift+tab", "left"],
		nextOption: ["down"],
		previousOption: ["up"],
		optionNote: ["n"],
		questionNote: ["shift+n"],
	},
	editor: {
		submit: ["enter"],
		close: ["esc"],
		nextTabWhenEmpty: ["tab", "right"],
		previousTabWhenEmpty: ["shift+tab", "left"],
		nextOptionWhenEmpty: ["down"],
		previousOptionWhenEmpty: ["up"],
	},
	noteEditor: {
		save: ["enter"],
		close: ["esc"],
		nextTabWhenEmpty: ["tab", "right"],
		previousTabWhenEmpty: ["shift+tab", "left"],
		nextOptionWhenEmpty: ["down"],
		previousOptionWhenEmpty: ["up"],
	},
	settingsModal: {
		close: ["esc", "ctrl+c", "?"],
		nextOption: ["down"],
		previousOption: ["up"],
		toggle: ["enter", "space"],
	},
};

const DEFAULT_BEHAVIOUR = {
	backgroundOnly: false,
	historyTools: false,
	autoSubmitWhenAnsweredWithoutNotes: false,
	confirmDismissWhenDirty: true,
	doublePressReviewShortcuts: true,
	presentSingleAsMulti: false,
	showFooterHints: true,
};
const DEFAULT_NOTIFICATIONS = { enabled: true, channels: ["bell"] };

// ---- Keys: the same rules as src/constants/keymaps.ts -------------------------------------------------------------
const LETTER = /^[a-z]$/;
const DIGIT = /^[0-9]$/;
const SYMBOL = /^[`\-=[\]\\;'.,/!@#$%^&*()_+|~{}:<>?]$/;
const FUNCTION_KEY = /^f([1-9]|1[0-2])$/;
const MODIFIER_ORDER = ["ctrl", "shift", "alt", "super"];
const SPECIAL = new Set([
	"esc",
	"enter",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageUp",
	"pageDown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);
const RESERVED = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
const KEY_ALIASES = {
	escape: "esc",
	return: "enter",
	spacebar: "space",
	del: "delete",
	ins: "insert",
	pgup: "pageUp",
	pageup: "pageUp",
	pgdown: "pageDown",
	pagedown: "pageDown",
	arrowup: "up",
	arrowdown: "down",
	arrowleft: "left",
	arrowright: "right",
};
const MODIFIERS = {
	ctrl: "ctrl",
	control: "ctrl",
	ctl: "ctrl",
	shift: "shift",
	alt: "alt",
	option: "alt",
	super: "super",
	cmd: "super",
	command: "super",
	meta: "super",
	win: "super",
	windows: "super",
};

function normalizeKeyId(raw) {
	const input = raw.trim();
	if (!input) {
		return;
	}
	const parts = input
		.toLowerCase()
		.split("+")
		.map((part) => part.trim())
		.filter(Boolean);
	if (parts.length === 0) {
		return;
	}
	const base = KEY_ALIASES[parts.at(-1)] ?? parts.at(-1);
	const modifiers = new Set();
	for (const part of parts.slice(0, -1)) {
		const modifier = MODIFIERS[part];
		if (!modifier) {
			return;
		}
		modifiers.add(modifier);
	}
	if (
		!(
			LETTER.test(base) ||
			DIGIT.test(base) ||
			SYMBOL.test(base) ||
			FUNCTION_KEY.test(base) ||
			SPECIAL.has(base)
		)
	) {
		return;
	}
	return [
		...MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)),
		base,
	].join("+");
}

const flatten = (bindings) =>
	Object.entries(bindings).flatMap(([action, keys]) =>
		keys.map((key) => ({ action, key }))
	);

/** The first rule a complete keymaps block breaks, or undefined. Same order of checks as the extension. */
function keymapProblem(keymaps) {
	for (const context of CONTEXTS) {
		const seen = new Map();
		for (const { action, key } of flatten(keymaps[context])) {
			if (RESERVED.has(key)) {
				return {
					reason:
						"The number keys 1 to 9 are fixed shortcuts and cannot be used.",
					action: `${context}.${action}`,
				};
			}
			if (seen.has(key)) {
				return {
					reason: `Two actions in this group use the same key (${context}.${seen.get(key)} and ${context}.${action}).`,
					action: `${context}.${action}`,
					conflictsWith: `${context}.${seen.get(key)}`,
				};
			}
			seen.set(key, action);
		}
	}
	const globals = new Map(
		flatten(keymaps.global).map(({ action, key }) => [key, `global.${action}`])
	);
	for (const context of CONTEXTS.filter(
		(name) => name !== "global" && name !== "settingsModal"
	)) {
		for (const { action, key } of flatten(keymaps[context])) {
			if (globals.has(key)) {
				return {
					reason: `A global shortcut already uses this key (${globals.get(key)} and ${context}.${action}).`,
					action: `${context}.${action}`,
					conflictsWith: globals.get(key),
				};
			}
		}
	}
	return;
}

/** What the extension makes of a saved `keymaps` value: its keymaps, or the defaults when it would refuse them. */
function effectiveKeymaps(saved) {
	if (saved === undefined || saved === null) {
		return { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: true };
	}
	if (typeof saved !== "object" || Array.isArray(saved)) {
		return { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: false };
	}
	const keymaps = {};
	for (const context of CONTEXTS) {
		const rawContext = saved[context];
		if (
			!rawContext ||
			typeof rawContext !== "object" ||
			Array.isArray(rawContext)
		) {
			return { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: false };
		}
		keymaps[context] = {};
		for (const action of Object.keys(DEFAULT_KEYMAPS[context])) {
			const raw = rawContext[action];
			const list = typeof raw === "string" ? [raw] : raw;
			if (!Array.isArray(list) || list.length === 0) {
				return { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: false };
			}
			const keys = [];
			for (const item of list) {
				const key = typeof item === "string" ? normalizeKeyId(item) : undefined;
				if (key === undefined) {
					return { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: false };
				}
				if (!keys.includes(key)) {
					keys.push(key);
				}
			}
			keymaps[context][action] = keys;
		}
	}
	return keymapProblem(keymaps)
		? { keymaps: structuredClone(DEFAULT_KEYMAPS), valid: false }
		: { keymaps, valid: true };
}

// ---- Notification channels ----------------------------------------------------------------------------------------
const NAMED_CHANNELS = ["bell", "osc9", "osc777"];
const isCommandChannel = (value) =>
	value !== null &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	value.type === "command" &&
	typeof value.command === "string";
const isUsableChannel = (value) =>
	NAMED_CHANNELS.includes(value) ||
	(isCommandChannel(value) && value.command.trim().length > 0);
const channelText = (channel) =>
	typeof channel === "string" ? channel : `command: ${channel.command}`;

/** The channels the extension would run for a saved value, and whether it skipped some. */
function effectiveChannels(saved) {
	if (!Array.isArray(saved)) {
		return { channels: [...DEFAULT_NOTIFICATIONS.channels], skipped: false };
	}
	const usable = saved.filter(isUsableChannel);
	return usable.length > 0
		? {
				channels: usable.map(channelText),
				skipped: usable.length !== saved.length,
			}
		: {
				channels: [...DEFAULT_NOTIFICATIONS.channels],
				skipped: saved.length > 0,
			};
}

function parseChannel(item) {
	if (NAMED_CHANNELS.includes(item)) {
		return item;
	}
	const command = /^command:\s*(\S.*)$/.exec(item);
	return command ? { type: "command", command: command[1] } : undefined;
}

// ---- Schema -------------------------------------------------------------------------------------------------------
const BEHAVIOUR_ROWS = [
	[
		"backgroundOnly",
		"Background questions only",
		"Queue questions instead of opening a blocking question. A project can override this (a trusted project only). Applies after /reload; /ask-mode changes it in a running session.",
		"reload",
		["global", "project"],
	],
	[
		"historyTools",
		"Question history tools",
		"Expose tools for searching and exporting past questions. Applies after /reload.",
		"reload",
	],
	[
		"autoSubmitWhenAnsweredWithoutNotes",
		"Auto-submit finished answers",
		"Submit once every question is answered and there are no notes to review.",
	],
	[
		"confirmDismissWhenDirty",
		"Confirm before discarding answers",
		"Ask before closing a question that has unsent answers or notes.",
	],
	[
		"doublePressReviewShortcuts",
		"Double-press review shortcuts",
		"Require a second shortcut press for the review action.",
	],
	[
		"presentSingleAsMulti",
		"Offer multiple answers for single-select",
		"Open single-select questions with multi-select controls. Applies to questions opened from now on.",
	],
	[
		"showFooterHints",
		"Keyboard hints",
		"Show available shortcuts below each question.",
	],
];

const SHORTCUTS = [
	[
		"global",
		"Global shortcuts",
		{ dismiss: "Dismiss question", settings: "Open Ask settings" },
	],
	[
		"main",
		"Question shortcuts",
		{
			confirm: "Confirm or continue",
			cancel: "Cancel the flow",
			changeQuestionType: "Change question type",
			toggle: "Toggle the option",
			nextTab: "Next question",
			previousTab: "Previous question",
			nextOption: "Next option",
			previousOption: "Previous option",
			optionNote: "Add an option note",
			questionNote: "Add a question note",
		},
	],
	[
		"editor",
		"Answer editor shortcuts",
		{
			submit: "Submit the custom answer",
			close: "Close the editor",
			nextTabWhenEmpty: "Next question when empty",
			previousTabWhenEmpty: "Previous question when empty",
			nextOptionWhenEmpty: "Next option when empty",
			previousOptionWhenEmpty: "Previous option when empty",
		},
	],
	[
		"noteEditor",
		"Note editor shortcuts",
		{
			save: "Save the note",
			close: "Close the editor",
			nextTabWhenEmpty: "Next question when empty",
			previousTabWhenEmpty: "Previous question when empty",
			nextOptionWhenEmpty: "Next option when empty",
			previousOptionWhenEmpty: "Previous option when empty",
		},
	],
	[
		"settingsModal",
		"Ask settings shortcuts",
		{
			close: "Close Ask settings",
			nextOption: "Next setting",
			previousOption: "Previous setting",
			toggle: "Change the setting",
		},
	],
];

const GLOBAL = ["global"];
const behaviourRow = ([
	id,
	label,
	description,
	reload = "live",
	scopes = GLOBAL,
]) => ({
	id,
	label,
	description,
	type: "boolean",
	default: DEFAULT_BEHAVIOUR[id],
	scopes,
	reload,
});
const keymapRow = (context, action, label) => ({
	id: `${context}.${action}`,
	label,
	description:
		"Pi key names separated by commas, such as ctrl+c, esc, shift+n or f2. Numbers 1 to 9 are fixed.",
	type: "list",
	separator: "comma",
	default: DEFAULT_KEYMAPS[context][action],
	minItems: 1,
	maxItems: 8,
	itemMaxLength: 40,
	scopes: GLOBAL,
	reload: "live",
});

const sections = [
	{
		id: "questions",
		title: "Questions",
		rows: BEHAVIOUR_ROWS.map(behaviourRow),
	},
	{
		id: "notifications",
		title: "Notifications",
		rows: [
			{
				id: "notifications.enabled",
				label: "Notify when Pi asks",
				description:
					"Use the configured channels when a question waits for you.",
				type: "boolean",
				default: DEFAULT_NOTIFICATIONS.enabled,
				scopes: GLOBAL,
				reload: "live",
			},
			{
				id: "notifications.channels",
				label: "Notification channels",
				description:
					"One per line: bell, osc9, osc777, or command: followed by a local command. A command receives ASK_NOTIFY_TITLE and ASK_NOTIFY_MESSAGE.",
				type: "list",
				separator: "line",
				default: DEFAULT_NOTIFICATIONS.channels,
				minItems: 1,
				maxItems: 10,
				itemMaxLength: 1000,
				scopes: GLOBAL,
				reload: "live",
			},
		],
	},
	...SHORTCUTS.map(([context, title, labels]) => ({
		id: context,
		title,
		advanced: true,
		rows: Object.entries(labels).map(([action, label]) =>
			keymapRow(context, action, label)
		),
	})),
];

const ROWS = new Map(
	sections.flatMap((section) =>
		section.rows.map((row) => [row.id, { ...row, section: section.id }])
	)
);
const SCOPED_ROWS = new Set(
	[...ROWS.values()]
		.filter((row) => row.scopes.includes("project"))
		.map((row) => row.id)
);

export const schema = {
	version: 1,
	extension: {
		id: "pi-agent-ask",
		title: "Ask User",
		description:
			"Choose how Pi presents questions, keeps drafts and alerts you.",
		storage: "extensions/pi-agent-ask.json in the agent folder",
		icon: "bell",
	},
	scopes: ["global", "project"],
	sections,
};

// ---- Files --------------------------------------------------------------------------------------------------------
const fail = (ctx, code, message, details) => {
	const Error_ = ctx.SettingsError;
	if (!Error_) {
		throw Object.assign(new Error(message), { code });
	}
	throw new Error_(code, message, details);
};

const storeFor = (ctx, file) => {
	if (typeof ctx.JsonStore !== "function") {
		// A host older than this adapter cannot give it the shared store; refuse instead of writing without the lock.
		throw Object.assign(
			new Error("The settings host is too old for this adapter."),
			{ code: "ADAPTER_INCOMPATIBLE" }
		);
	}
	return new ctx.JsonStore(file);
};

const globalFile = (ctx) =>
	path.join(ctx.agentDir, "extensions", "pi-agent-ask.json");
const projectFile = (ctx) =>
	path.join(ctx.projectRoot, ".pi", "extensions", "pi-agent-ask.json");
const isRecord = (value) =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const sameList = (a, b) =>
	a.length === b.length && a.every((item, index) => item === b[index]);

/** The global file the way the extension's schema (version 5) reads it; anything else it would refuse. */
function checkGlobal(ctx, object, exists) {
	if (!exists) {
		return;
	}
	const version = object.schemaVersion;
	if (Number.isInteger(version) && version < SCHEMA_VERSION) {
		fail(
			ctx,
			"STORE_INVALID",
			"This Ask User config uses an older format. Open /ask-settings in Pi and change a setting once to upgrade it, then open this page again. Nothing was changed.",
			{ schemaVersion: version }
		);
	}
	const bad = (reason) =>
		fail(
			ctx,
			"STORE_INVALID",
			`Ask User cannot read its config file (${reason}); fix or delete it first. Nothing was changed.`
		);
	if (version !== SCHEMA_VERSION) {
		bad("unsupported schema version");
	}
	if (object.behaviour !== undefined) {
		if (!isRecord(object.behaviour)) {
			bad("behaviour");
		}
		for (const key of Object.keys(DEFAULT_BEHAVIOUR)) {
			if (
				object.behaviour[key] !== undefined &&
				typeof object.behaviour[key] !== "boolean"
			) {
				bad(`behaviour.${key}`);
			}
		}
	}
	if (object.notifications !== undefined) {
		if (!isRecord(object.notifications)) {
			bad("notifications");
		}
		if (
			object.notifications.enabled !== undefined &&
			typeof object.notifications.enabled !== "boolean"
		) {
			bad("notifications.enabled");
		}
		const channels = object.notifications.channels;
		if (
			channels !== undefined &&
			!(
				Array.isArray(channels) &&
				channels.every(
					(channel) =>
						NAMED_CHANNELS.includes(channel) || isCommandChannel(channel)
				)
			)
		) {
			bad("notifications.channels");
		}
	}
	if (object.keymaps !== undefined) {
		if (
			!(
				isRecord(object.keymaps) &&
				CONTEXTS.every((context) => isRecord(object.keymaps[context]))
			)
		) {
			bad("keymaps");
		}
		for (const context of CONTEXTS) {
			for (const value of Object.values(object.keymaps[context])) {
				if (
					!(
						typeof value === "string" ||
						(Array.isArray(value) &&
							value.every((item) => typeof item === "string"))
					)
				) {
					bad("keymaps");
				}
			}
		}
	}
}

/** The project file the way the extension reads it: an object whose `behaviour.backgroundOnly`, if any, is a boolean. */
function checkProject(ctx, object, exists) {
	if (!exists) {
		return;
	}
	const bad = () =>
		fail(
			ctx,
			"STORE_INVALID",
			"Ask User cannot read this project's config file; fix or delete it first. Nothing was changed."
		);
	if (object.behaviour !== undefined && !isRecord(object.behaviour)) {
		bad();
	}
	if (
		object.behaviour?.backgroundOnly !== undefined &&
		typeof object.behaviour.backgroundOnly !== "boolean"
	) {
		bad();
	}
}

async function readGlobal(ctx) {
	const read = await storeFor(ctx, globalFile(ctx)).read();
	// An empty object is a file nothing has been saved to yet; the first save here turns it into a version 5 config.
	checkGlobal(ctx, read.object, Object.keys(read.object).length > 0);
	return read;
}

async function readProject(ctx) {
	const read = await storeFor(ctx, projectFile(ctx)).read();
	checkProject(ctx, read.object, read.exists);
	return read;
}

/** Every row's effective value in the global file, as the extension resolves it. */
function globalValues(object) {
	const values = new Map();
	for (const key of Object.keys(DEFAULT_BEHAVIOUR)) {
		values.set(
			key,
			typeof object.behaviour?.[key] === "boolean"
				? object.behaviour[key]
				: DEFAULT_BEHAVIOUR[key]
		);
	}
	values.set(
		"notifications.enabled",
		typeof object.notifications?.enabled === "boolean"
			? object.notifications.enabled
			: DEFAULT_NOTIFICATIONS.enabled
	);
	const channels = effectiveChannels(object.notifications?.channels);
	values.set("notifications.channels", channels.channels);
	const keymaps = effectiveKeymaps(object.keymaps);
	for (const context of CONTEXTS) {
		for (const [action, keys] of Object.entries(keymaps.keymaps[context])) {
			values.set(`${context}.${action}`, keys);
		}
	}
	return {
		values,
		skippedChannels: channels.skipped,
		keymapsValid: keymaps.valid,
		keymaps: keymaps.keymaps,
	};
}

const KEYMAP_NOTE =
	"The saved shortcuts are not valid, so Ask User uses its defaults until one is saved here or the file is fixed.";
const CHANNEL_NOTE =
	"Some saved channels are not valid and are skipped by Ask User.";

export async function readValues(ctx, scope) {
	if (scope === "project") {
		const project = await readProject(ctx);
		const global = await readGlobal(ctx).catch(() => ({ object: {} }));
		const saved = project.object.behaviour?.backgroundOnly;
		const inherited = globalValues(global.object).values.get("backgroundOnly");
		return {
			revision: project.revision,
			values: {
				backgroundOnly:
					typeof saved === "boolean"
						? { value: saved, origin: "project", overridden: true }
						: {
								value: inherited,
								origin:
									inherited === DEFAULT_BEHAVIOUR.backgroundOnly
										? "default"
										: "global",
								overridden: false,
							},
			},
		};
	}
	const read = await readGlobal(ctx);
	const resolved = globalValues(read.object);
	const values = {};
	for (const row of ROWS.values()) {
		const value = resolved.values.get(row.id);
		const overridden = Array.isArray(value)
			? !sameList(value, row.default)
			: value !== row.default;
		const note =
			row.id === "notifications.channels" && resolved.skippedChannels
				? CHANNEL_NOTE
				: row.section !== "questions" &&
						row.section !== "notifications" &&
						!resolved.keymapsValid
					? KEYMAP_NOTE
					: undefined;
		values[row.id] = {
			value,
			origin: overridden ? "global" : "default",
			overridden,
			...(note ? { note } : {}),
		};
	}
	// A project can override the question mode; say so where the global value is shown.
	if (ctx.projectRoot && ctx.projectTrusted) {
		const project = await readProject(ctx).catch(() => undefined);
		if (typeof project?.object.behaviour?.backgroundOnly === "boolean") {
			values.backgroundOnly.note =
				"This project has its own value for this setting, which wins here. This value applies in other projects.";
		}
	}
	return { revision: read.revision, values };
}

// ---- Writing ------------------------------------------------------------------------------------------------------
const invalid = (ctx, rowId, reason, extra) =>
	fail(ctx, "INVALID_VALUE", `Invalid value for ${rowId}: ${reason}`, {
		rowId,
		reason,
		...extra,
	});

/** Turn what a person typed for a keymap row into Pi's canonical keys, or refuse it naming the item. */
function parseKeys(ctx, row, items) {
	const keys = [];
	items.forEach((item, index) => {
		const key = normalizeKeyId(item);
		if (key === undefined) {
			invalid(ctx, row.id, `item ${index + 1} is not a key Pi knows`, {
				index,
			});
		}
		if (!keys.includes(key)) {
			keys.push(key);
		}
	});
	return keys;
}

/** The first of `keys` (a change to `context`) that breaks a rule, as an item index; -1 when none does. */
function offendingIndex(keymaps, context, action, keys) {
	const others = flatten(keymaps[context])
		.filter((entry) => entry.action !== action)
		.map((entry) => entry.key);
	const crossing =
		context === "global"
			? CONTEXTS.filter(
					(name) => name !== "global" && name !== "settingsModal"
				).flatMap((name) => flatten(keymaps[name]).map((entry) => entry.key))
			: context === "settingsModal"
				? []
				: flatten(keymaps.global).map((entry) => entry.key);
	return keys.findIndex(
		(key) => RESERVED.has(key) || others.includes(key) || crossing.includes(key)
	);
}

/** The keymaps block to save when one row changes: the effective block with the row replaced, checked as a whole. */
function nextKeymaps(ctx, saved, row, keys) {
	const keymaps = structuredClone(effectiveKeymaps(saved).keymaps);
	const dot = row.id.indexOf(".");
	const [context, action] = [row.id.slice(0, dot), row.id.slice(dot + 1)];
	keymaps[context][action] = keys;
	const problem = keymapProblem(keymaps);
	if (problem) {
		const index = offendingIndex(keymaps, context, action, keys);
		// Name the other action of the clash, not the one being edited.
		const other = [problem.action, problem.conflictsWith].find(
			(id) => id !== undefined && id !== row.id
		);
		invalid(ctx, row.id, problem.reason, {
			...(index >= 0 ? { index } : {}),
			...(problem.conflictsWith && other ? { conflictsWith: other } : {}),
		});
	}
	return keymaps;
}

function toStored(ctx, row, value) {
	if (row.id === "notifications.channels") {
		return value.map((item, index) => {
			const channel = parseChannel(item);
			if (channel === undefined) {
				invalid(
					ctx,
					row.id,
					`item ${index + 1} is not bell, osc9, osc777 or command: followed by a command`,
					{ index }
				);
			}
			return channel;
		});
	}
	return parseKeys(ctx, row, value);
}

const ensureFile = (object) => {
	object.schemaVersion = SCHEMA_VERSION;
};

function writeGlobal(object, row, stored) {
	ensureFile(object);
	if (row.section === "questions") {
		object.behaviour = {
			...(isRecord(object.behaviour) ? object.behaviour : {}),
			[row.id]: stored,
		};
	} else if (row.section === "notifications") {
		const key = row.id.slice("notifications.".length);
		object.notifications = {
			...(isRecord(object.notifications) ? object.notifications : {}),
			[key]: stored,
		};
	} else {
		object.keymaps = stored; // the whole block, complete
	}
}

function clearGlobal(object, row) {
	if (row.section === "questions") {
		delete object.behaviour?.[row.id];
	} else if (row.section === "notifications") {
		delete object.notifications?.[row.id.slice("notifications.".length)];
	} else {
		const keymaps = effectiveKeymaps(object.keymaps).keymaps;
		const [context, action] = [
			row.id.slice(0, row.id.indexOf(".")),
			row.id.slice(row.id.indexOf(".") + 1),
		];
		keymaps[context][action] = [...row.default];
		object.keymaps = keymaps;
	}
}

function rowFor(ctx, rowId, scope) {
	const row = ROWS.get(rowId);
	if (!row) {
		fail(ctx, "ROW_NOT_FOUND", "Ask User has no such setting.", { rowId });
	}
	if (scope === "project" && !SCOPED_ROWS.has(rowId)) {
		fail(
			ctx,
			"SCOPE_UNAVAILABLE",
			"A project can only override the question mode.",
			{ rowId, scope }
		);
	}
	return row;
}

export const adapter = {
	contract: 1,
	schema: () => schema,
	read: (ctx, scope) => readValues(ctx, scope),

	async set(ctx, { rowId, scope, value, expectedRevision }) {
		const row = rowFor(ctx, rowId, scope);
		if (scope === "project") {
			const store = storeFor(ctx, projectFile(ctx));
			if (typeof value !== "boolean") {
				invalid(ctx, rowId, "expected true or false");
			}
			return store
				.update(expectedRevision, (object) => {
					checkProject(ctx, object, true);
					object.behaviour = {
						...(isRecord(object.behaviour) ? object.behaviour : {}),
						backgroundOnly: value,
					};
				})
				.then(({ revision }) => ({ revision }));
		}
		const store = storeFor(ctx, globalFile(ctx));
		const stored = row.type === "list" ? toStored(ctx, row, value) : value;
		const { revision } = await store.update(expectedRevision, (object) => {
			checkGlobal(ctx, object, Object.keys(object).length > 0);
			// A keymaps change is checked against the block as it is in the file under the lock, and saved complete.
			const isKeymap =
				row.section !== "questions" && row.section !== "notifications";
			writeGlobal(
				object,
				row,
				isKeymap ? nextKeymaps(ctx, object.keymaps, row, stored) : stored
			);
		});
		return { revision };
	},

	async reset(ctx, { rowId, scope, expectedRevision }) {
		const row = rowFor(ctx, rowId, scope);
		if (scope === "project") {
			const { revision } = await storeFor(ctx, projectFile(ctx)).update(
				expectedRevision,
				(object) => {
					checkProject(ctx, object, true);
					if (isRecord(object.behaviour)) {
						delete object.behaviour.backgroundOnly;
						if (Object.keys(object.behaviour).length === 0) {
							delete object.behaviour;
						}
					}
				}
			);
			return { revision };
		}
		const { revision } = await storeFor(ctx, globalFile(ctx)).update(
			expectedRevision,
			(object) => {
				checkGlobal(ctx, object, Object.keys(object).length > 0);
				ensureFile(object);
				clearGlobal(object, row);
			}
		);
		return { revision };
	},

	async resetSection(ctx, { sectionId, scope, expectedRevision }) {
		const section = sections.find((candidate) => candidate.id === sectionId);
		const rows = section.rows.filter((row) => row.scopes.includes(scope));
		if (scope === "project") {
			if (rows.some((row) => row.id === "backgroundOnly")) {
				return adapter.reset(ctx, {
					rowId: "backgroundOnly",
					scope,
					expectedRevision,
				});
			}
			return {
				revision: (await storeFor(ctx, projectFile(ctx)).read()).revision,
			};
		}
		const { revision } = await storeFor(ctx, globalFile(ctx)).update(
			expectedRevision,
			(object) => {
				checkGlobal(ctx, object, Object.keys(object).length > 0);
				ensureFile(object);
				for (const row of rows) {
					clearGlobal(object, row);
				}
			}
		);
		return { revision };
	},
};

export default adapter;
