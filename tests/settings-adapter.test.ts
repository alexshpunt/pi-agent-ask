import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { getProjectAskConfigPath } from "../src/ask-mode.ts";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import { AskConfigStore } from "../src/config/store.ts";
import {
	DEFAULT_ASK_KEYMAPS,
	normalizeConfiguredKeymaps,
} from "../src/constants/keymaps.ts";
// @ts-expect-error The adapter is plain JavaScript that the settings host runs.
import { adapter } from "../src/settings-adapter.mjs";

const packageJson = JSON.parse(
	await readFile(new URL("../package.json", import.meta.url), "utf8")
);

/** The host's JsonStore without the lock: read, then update with a revision; unknown fields are kept. */
class TestStore {
	private readonly file: string;
	constructor(file: string) {
		this.file = file;
	}
	async read(): Promise<{
		exists: boolean;
		object: Record<string, unknown>;
		revision: string;
	}> {
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch {
			return { exists: false, object: {}, revision: hash("") };
		}
		try {
			const object = JSON.parse(text);
			if (!object || typeof object !== "object" || Array.isArray(object)) {
				throw new Error("not an object");
			}
			return { exists: true, object, revision: hash(text) };
		} catch {
			throw new TestError("STORE_INVALID", "not valid JSON");
		}
	}
	async update(
		expected: string | undefined,
		mutate: (object: Record<string, unknown>) => void
	): Promise<{ revision: string }> {
		const current = await this.read();
		if (expected !== undefined && expected !== current.revision) {
			throw new TestError("STALE_REVISION", "stale");
		}
		const next = structuredClone(current.object);
		mutate(next);
		const text = `${JSON.stringify(next, null, 2)}\n`;
		await mkdir(dirname(this.file), { recursive: true });
		await writeFile(`${this.file}.tmp`, text);
		await rename(`${this.file}.tmp`, this.file);
		return { revision: hash(text) };
	}
}
const hash = (text: string) =>
	`r1:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;

class TestError extends Error {
	readonly code: string;
	readonly details?: Record<string, unknown>;
	constructor(
		code: string,
		message: string,
		details?: Record<string, unknown>
	) {
		super(message);
		this.code = code;
		this.details = details;
	}
}

interface Row {
	default: unknown;
	id: string;
	scopes: string[];
	section?: string;
	type: string;
}

let root = "";
let agentDir = "";
let projectRoot = "";
const ctx = (extra: Record<string, unknown> = {}) => ({
	agentDir,
	home: root,
	JsonStore: TestStore,
	projectRoot,
	projectTrusted: true,
	SettingsError: TestError,
	...extra,
});
const globalFile = () => join(agentDir, "extensions", "pi-agent-ask.json");
const projectFile = () => getProjectAskConfigPath(projectRoot);
const schema = adapter.schema(ctx());
const rows: Row[] = schema.sections.flatMap(
	(section: { rows: Row[] }) => section.rows
);
const read = (scope = "global") => adapter.read(ctx(), scope);
const set = async (rowId: string, value: unknown, scope = "global") =>
	adapter.set(ctx(), {
		expectedRevision: (await read(scope)).revision,
		rowId,
		scope,
		value,
	});
const saved = async (file = globalFile()) =>
	JSON.parse(await readFile(file, "utf8"));
const rejects = (promise: Promise<unknown>, code: string) =>
	assert.rejects(
		promise,
		(error: unknown) => (error as TestError).code === code
	);

async function withTemp(run: () => Promise<void>): Promise<void> {
	root = await mkdtemp(join(tmpdir(), "ask-settings-adapter-"));
	agentDir = join(root, "agent");
	projectRoot = join(root, "project");
	await mkdir(join(agentDir, "extensions"), { recursive: true });
	await mkdir(join(projectRoot, ".pi", "extensions"), { recursive: true });
	try {
		await run();
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}
const scenario = (name: string, run: () => Promise<void>) =>
	test(name, () => withTemp(run));

test("the adapter is declared in package.json and ships with the package", () => {
	assert.deepEqual(packageJson.herdrSettings, {
		adapter: "./src/settings-adapter.mjs",
		contract: 1,
	});
	assert.ok(packageJson.files.includes("src/"));
});

test("it shows exactly the settings the extension has, with the extension's defaults", () => {
	const ids = new Set(rows.map((row) => row.id));
	for (const [key, value] of Object.entries(DEFAULT_ASK_CONFIG.behaviour)) {
		assert.equal(rows.find((row) => row.id === key)?.default, value, key);
	}
	assert.equal(
		rows.find((row) => row.id === "notifications.enabled")?.default,
		DEFAULT_ASK_CONFIG.notifications.enabled
	);
	assert.deepEqual(
		rows.find((row) => row.id === "notifications.channels")?.default,
		DEFAULT_ASK_CONFIG.notifications.channels
	);
	for (const [context, actions] of Object.entries(DEFAULT_ASK_KEYMAPS)) {
		for (const [action, keys] of Object.entries(actions)) {
			assert.deepEqual(
				rows.find((row) => row.id === `${context}.${action}`)?.default,
				keys,
				`${context}.${action}`
			);
		}
	}
	const expected =
		Object.keys(DEFAULT_ASK_CONFIG.behaviour).length +
		2 +
		Object.values(DEFAULT_ASK_KEYMAPS).reduce(
			(sum, actions) => sum + Object.keys(actions).length,
			0
		);
	assert.equal(ids.size, expected, "no row the extension lacks, none missing");
});

test("only the question mode has a project scope", () => {
	const projectRows = rows.filter((row) => row.scopes.includes("project"));
	assert.deepEqual(
		projectRows.map((row) => row.id),
		["backgroundOnly"]
	);
});

scenario("a missing file reads as the defaults", async () => {
	const { values, revision } = await read();
	assert.match(revision, /^r1:[0-9a-f]{24}$/);
	for (const row of rows) {
		assert.deepEqual(
			values[row.id],
			{ origin: "default", overridden: false, value: row.default },
			row.id
		);
	}
});

scenario(
	"what the extension saved is what the page shows, and what the page saves is what the extension loads",
	async () => {
		const store = new AskConfigStore(globalFile());
		const config = await store.getConfig();
		await store.save({
			...config,
			behaviour: {
				...config.behaviour,
				showFooterHints: false,
				historyTools: true,
			},
			notifications: {
				channels: [
					"bell",
					{ command: "notify-send \"Pi\" 'asks'", type: "command" },
				],
				enabled: false,
			},
		});
		const shown = (await read()).values;
		assert.equal(shown.showFooterHints.value, false);
		assert.equal(shown.historyTools.overridden, true);
		assert.equal(shown["notifications.enabled"].value, false);
		assert.deepEqual(shown["notifications.channels"].value, [
			"bell",
			"command: notify-send \"Pi\" 'asks'",
		]);

		await set("autoSubmitWhenAnsweredWithoutNotes", true);
		await set("notifications.channels", ["osc9", "command: say hello, world"]);
		await set("main.nextTab", ["Tab", "pgdown", "ctrl+Right"]);
		await set("global.settings", ["F2"]);
		const loaded = await new AskConfigStore(globalFile()).getConfig();
		assert.equal(loaded.behaviour.autoSubmitWhenAnsweredWithoutNotes, true);
		assert.equal(loaded.behaviour.showFooterHints, false);
		assert.deepEqual(loaded.notifications.channels, [
			"osc9",
			{ command: "say hello, world", type: "command" },
		]);
		assert.deepEqual(loaded.keymaps.main.nextTab, [
			"tab",
			"pageDown",
			"ctrl+right",
		]);
		assert.deepEqual(loaded.keymaps.global.settings, ["f2"]);
		// Everything the page did not touch is still what the extension had.
		assert.deepEqual(
			loaded.keymaps.main.confirm,
			DEFAULT_ASK_KEYMAPS.main.confirm
		);
		const after = (await read()).values;
		assert.deepEqual(after["main.nextTab"], {
			origin: "global",
			overridden: true,
			value: ["tab", "pageDown", "ctrl+right"],
		});
		assert.deepEqual(after["notifications.channels"].value, [
			"osc9",
			"command: say hello, world",
		]);
	}
);

scenario(
	"writing every default gives the extension's default config",
	async () => {
		for (const row of rows) await set(row.id, row.default);
		assert.deepEqual(
			await new AskConfigStore(globalFile()).getConfig(),
			DEFAULT_ASK_CONFIG
		);
		const { values } = await read();
		for (const row of rows)
			assert.equal(values[row.id].overridden, false, row.id);
	}
);

scenario(
	"unknown fields stay, and a file the extension would refuse is never edited",
	async () => {
		await writeFile(
			globalFile(),
			JSON.stringify({
				future: { keep: [1] },
				schemaVersion: 5,
				behaviour: { custom: 1 },
			})
		);
		await set("showFooterHints", false);
		assert.deepEqual(await saved(), {
			behaviour: { custom: 1, showFooterHints: false },
			future: { keep: [1] },
			schemaVersion: 5,
		});

		for (const bad of [
			"{nope",
			JSON.stringify({
				schemaVersion: 5,
				behaviour: { showFooterHints: "no" },
			}),
			JSON.stringify({ schemaVersion: 7 }),
			JSON.stringify({
				schemaVersion: 5,
				notifications: { channels: ["email"] },
			}),
			JSON.stringify([1]),
		]) {
			await writeFile(globalFile(), bad);
			await rejects(read(), "STORE_INVALID");
			await rejects(
				adapter.set(ctx(), {
					expectedRevision: undefined,
					rowId: "showFooterHints",
					scope: "global",
					value: true,
				}),
				"STORE_INVALID"
			);
			assert.equal(await readFile(globalFile(), "utf8"), bad);
		}
	}
);

scenario(
	"an older config format asks for an upgrade by Ask User itself and changes nothing",
	async () => {
		const text = JSON.stringify({
			behaviour: { showFooterHints: false },
			schemaVersion: 4,
		});
		await writeFile(globalFile(), text);
		await assert.rejects(
			read(),
			(error: unknown) =>
				(error as TestError).code === "STORE_INVALID" &&
				/older format/.test((error as Error).message)
		);
		assert.equal(await readFile(globalFile(), "utf8"), text);
	}
);

scenario(
	"a stale revision is refused and the file stays as it was",
	async () => {
		await set("showFooterHints", false);
		const text = await readFile(globalFile(), "utf8");
		await rejects(
			adapter.set(ctx(), {
				expectedRevision: "r1:000000000000000000000000",
				rowId: "historyTools",
				scope: "global",
				value: true,
			}),
			"STALE_REVISION"
		);
		assert.equal(await readFile(globalFile(), "utf8"), text);
	}
);

scenario(
	"reset puts a row back: behaviour keys go, shortcuts return to the defaults, the file stays complete",
	async () => {
		await set("showFooterHints", false);
		await set("main.confirm", ["ctrl+j"]);
		await set("notifications.channels", ["osc777"]);
		for (const rowId of [
			"showFooterHints",
			"main.confirm",
			"notifications.channels",
		]) {
			await adapter.reset(ctx(), {
				expectedRevision: (await read()).revision,
				rowId,
				scope: "global",
			});
		}
		const file = await saved();
		assert.equal("showFooterHints" in file.behaviour, false);
		assert.deepEqual(file.keymaps.main.confirm, ["enter"]);
		assert.equal("channels" in file.notifications, false);
		assert.deepEqual(
			await new AskConfigStore(globalFile()).getConfig(),
			DEFAULT_ASK_CONFIG
		);
	}
);

scenario(
	"reset section resets every row of the section and nothing else",
	async () => {
		await set("showFooterHints", false);
		await set("notifications.enabled", false);
		await set("main.confirm", ["ctrl+j"]);
		await adapter.resetSection(ctx(), {
			expectedRevision: (await read()).revision,
			scope: "global",
			sectionId: "main",
		});
		const { values } = await read();
		assert.equal(values["main.confirm"].overridden, false);
		assert.equal(values.showFooterHints.value, false);
		assert.equal(values["notifications.enabled"].value, false);
	}
);

scenario(
	"a keymaps block the extension would ignore reads as the defaults with a note, and one save repairs it",
	async () => {
		await writeFile(
			globalFile(),
			JSON.stringify({
				keymaps: {
					...DEFAULT_ASK_KEYMAPS,
					main: {
						...DEFAULT_ASK_KEYMAPS.main,
						confirm: ["enter"],
						cancel: ["enter"],
					},
				},
				schemaVersion: 5,
			})
		);
		assert.equal(
			normalizeConfiguredKeymaps(
				JSON.parse(await readFile(globalFile(), "utf8")).keymaps
			).ok,
			false
		);
		const { values } = await read();
		assert.deepEqual(values["main.cancel"].value, ["esc"]);
		assert.match(values["main.cancel"].note, /not valid/);
		assert.equal(values.showFooterHints.note, undefined);
		await set("main.cancel", ["ctrl+q"]);
		assert.equal(normalizeConfiguredKeymaps((await saved()).keymaps).ok, true);
		assert.equal((await read()).values["main.cancel"].note, undefined);
	}
);

// The adapter's key rules are a copy of the extension's. Prove they agree on a spread of inputs.
scenario(
	"key rules: the adapter accepts what the extension accepts and refuses what it refuses",
	async () => {
		const candidates: string[][] = [
			["a"],
			["ctrl+x"],
			["Ctrl+X"],
			["control+c"],
			["escape"],
			["Return"],
			["pgup"],
			["PageDown"],
			["f12"],
			["f13"],
			["shift+tab", "left"],
			["alt+super+k"],
			["win+k"],
			["hyper+k"],
			["1"],
			["9"],
			["0"],
			["ctrl+1"],
			["?"],
			["@"],
			["shift+n"],
			["n", "n"],
			["tab"],
			["enter"],
			["esc"],
			["ctrl+c"],
			["space"],
			["down"],
			["up"],
			["t"],
			["bogus"],
			["ctrl+"],
			["+"],
			["ctrl+shift+alt+f5"],
		];
		let compared = 0;
		for (const row of rows.filter(
			(candidate) =>
				candidate.type === "list" && candidate.section !== "notifications"
		)) {
			const dot = row.id.indexOf(".");
			const [context, action] = [row.id.slice(0, dot), row.id.slice(dot + 1)];
			for (const keys of candidates) {
				await rm(globalFile(), { force: true });
				const block = structuredClone(DEFAULT_ASK_KEYMAPS) as Record<
					string,
					Record<string, string[]>
				>;
				block[context][action] = keys;
				const expected = normalizeConfiguredKeymaps(block).ok;
				const accepted = await set(row.id, keys).then(
					() => true,
					() => false
				);
				assert.equal(accepted, expected, `${row.id} = ${keys.join(" ")}`);
				if (accepted) {
					const store = await new AskConfigStore(globalFile()).getConfig();
					assert.deepEqual(
						(
							store.keymaps as unknown as Record<
								string,
								Record<string, string[]>
							>
						)[context][action],
						(
							normalizeConfiguredKeymaps(block) as {
								keymaps: Record<string, Record<string, string[]>>;
							}
						).keymaps[context][action]
					);
				}
				compared += 1;
			}
		}
		assert.ok(compared > 500);
	}
);

scenario(
	"a refused shortcut names the item and the other action, never a key, and writes nothing",
	async () => {
		await set("showFooterHints", false);
		const text = await readFile(globalFile(), "utf8");
		const attempts: Array<
			[string, string[], number | undefined, string | undefined]
		> = [
			["main.cancel", ["ctrl+j", "enter"], 1, "main.confirm"],
			["main.cancel", ["ctrl+j", "nonsense"], 1, undefined],
			["main.cancel", ["ctrl+j", "7"], 1, undefined],
			["main.toggle", ["ctrl+c"], 0, "global.dismiss"],
			["global.settings", ["enter"], 0, "main.confirm"],
		];
		for (const [rowId, keys, index, conflictsWith] of attempts) {
			const error = await adapter
				.set(ctx(), {
					expectedRevision: (await read()).revision,
					rowId,
					scope: "global",
					value: keys,
				})
				.then(
					() => undefined,
					(caught: TestError) => caught
				);
			assert.equal(error?.code, "INVALID_VALUE", `${rowId} ${keys.join()}`);
			assert.equal(error?.details?.index, index, `${rowId} ${keys.join()}`);
			assert.equal(error?.details?.conflictsWith, conflictsWith);
			for (const key of keys)
				assert.ok(
					!JSON.stringify(error).includes(`"${key}"`) &&
						!String(error?.message).includes(key)
				);
		}
		assert.equal(await readFile(globalFile(), "utf8"), text);
	}
);

scenario(
	"notification channels: bell, osc9, osc777 and commands; anything else is refused by item",
	async () => {
		for (const [value, index] of [
			[["bell", "email"], 1],
			[["command:"], 0],
			[["BELL"], 0],
			[["command: "], 0],
		] as Array<[string[], number]>) {
			const error = await adapter
				.set(ctx(), {
					expectedRevision: undefined,
					rowId: "notifications.channels",
					scope: "global",
					value,
				})
				.then(
					() => undefined,
					(caught: TestError) => caught
				);
			assert.equal(error?.code, "INVALID_VALUE", value.join());
			assert.equal(error?.details?.index, index);
		}
		await set("notifications.channels", [
			"bell",
			"command: echo $ASK_NOTIFY_MESSAGE >> /tmp/x",
		]);
		assert.deepEqual((await saved()).notifications.channels, [
			"bell",
			{ command: "echo $ASK_NOTIFY_MESSAGE >> /tmp/x", type: "command" },
		]);
		// Channels the extension skips are not shown as if they ran.
		await writeFile(
			globalFile(),
			JSON.stringify({
				notifications: {
					channels: ["bell", { command: "  ", type: "command" }],
				},
				schemaVersion: 5,
			})
		);
		const shown = (await read()).values["notifications.channels"];
		assert.deepEqual(shown.value, ["bell"]);
		assert.match(shown.note, /skipped/);
	}
);

scenario(
	"project scope: only the question mode, inherited until a trusted project sets it",
	async () => {
		await set("backgroundOnly", true);
		let project = await read("project");
		assert.deepEqual(project.values.backgroundOnly, {
			origin: "global",
			overridden: false,
			value: true,
		});
		await set("backgroundOnly", false, "project");
		project = await read("project");
		assert.deepEqual(project.values.backgroundOnly, {
			origin: "project",
			overridden: true,
			value: false,
		});
		assert.deepEqual(await saved(projectFile()), {
			behaviour: { backgroundOnly: false },
		});
		assert.equal((await read()).values.backgroundOnly.value, true);
		assert.match(
			(await read()).values.backgroundOnly.note,
			/project has its own value/
		);
		await rejects(
			adapter.set(ctx(), {
				expectedRevision: undefined,
				rowId: "showFooterHints",
				scope: "project",
				value: false,
			}),
			"SCOPE_UNAVAILABLE"
		);
		await adapter.reset(ctx(), {
			expectedRevision: (await read("project")).revision,
			rowId: "backgroundOnly",
			scope: "project",
		});
		assert.deepEqual(await saved(projectFile()), {});
		assert.equal(
			(await read("project")).values.backgroundOnly.origin,
			"global"
		);
	}
);

scenario(
	"the project file keeps its other fields and a broken one is never edited",
	async () => {
		await writeFile(
			projectFile(),
			JSON.stringify({ behaviour: { other: 1 }, extra: true })
		);
		await set("backgroundOnly", true, "project");
		assert.deepEqual(await saved(projectFile()), {
			behaviour: { backgroundOnly: true, other: 1 },
			extra: true,
		});
		await writeFile(
			projectFile(),
			JSON.stringify({ behaviour: { backgroundOnly: "yes" } })
		);
		await rejects(read("project"), "STORE_INVALID");
		assert.equal(
			await readFile(projectFile(), "utf8"),
			JSON.stringify({ behaviour: { backgroundOnly: "yes" } })
		);
	}
);

scenario(
	"a section reset in project scope only touches the question mode",
	async () => {
		await set("backgroundOnly", true, "project");
		await adapter.resetSection(ctx(), {
			expectedRevision: (await read("project")).revision,
			scope: "project",
			sectionId: "notifications",
		});
		assert.equal(
			(await read("project")).values.backgroundOnly.overridden,
			true
		);
		await adapter.resetSection(ctx(), {
			expectedRevision: (await read("project")).revision,
			scope: "project",
			sectionId: "questions",
		});
		assert.equal(
			(await read("project")).values.backgroundOnly.overridden,
			false
		);
	}
);

test("needs a host that supplies the shared store", async () => {
	await rejects(
		adapter.read({ agentDir: "/nonexistent" }, "global"),
		"ADAPTER_INCOMPATIBLE"
	);
});
