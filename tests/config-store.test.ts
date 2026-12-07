import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import type { AskConfig } from "../src/config/schema.ts";
import {
	AskConfigStore,
	getAskConfigStore,
	resetAskConfigStore,
} from "../src/config/store.ts";

const DEFAULT_KEYMAPS_NOTICE_PATTERN =
	/Using default ask keymaps for this session/;
const SAVE_FAILURE_PATTERN =
	/Unable to save ask config .* managed outside pi-agent-ask/;

function expectedConfigFile(
	overrides: { behaviour?: typeof DEFAULT_ASK_CONFIG.behaviour } = {}
) {
	return {
		schemaVersion: 5,
		behaviour: overrides.behaviour ?? DEFAULT_ASK_CONFIG.behaviour,
		keymaps: DEFAULT_ASK_CONFIG.keymaps,
		notifications: DEFAULT_ASK_CONFIG.notifications,
	};
}

async function makeTempPath(name: string): Promise<string> {
	const root = await import("node:fs/promises").then(({ mkdtemp }) =>
		mkdtemp(join(tmpdir(), name))
	);
	return join(root, "pi-agent-ask.json");
}

test("resetAskConfigStore reloads the global store from disk", async () => {
	const root = await import("node:fs/promises").then(({ mkdtemp }) =>
		mkdtemp(join(tmpdir(), "pi-ask-config-reset-"))
	);
	const path = join(root, "extensions", "pi-agent-ask.json");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(
		path,
		JSON.stringify({
			...expectedConfigFile(),
			behaviour: {
				...DEFAULT_ASK_CONFIG.behaviour,
				autoSubmitWhenAnsweredWithoutNotes: true,
			},
		})
	);
	process.env.PI_CODING_AGENT_DIR = root;
	resetAskConfigStore();
	getAskConfigStore().setConfig(DEFAULT_ASK_CONFIG);

	resetAskConfigStore();
	const result = await getAskConfigStore().ensureLoaded();

	assert.equal(
		result.config.behaviour.autoSubmitWhenAnsweredWithoutNotes,
		true
	);
	delete process.env.PI_CODING_AGENT_DIR;
	resetAskConfigStore();
	await rm(root, { force: true, recursive: true });
});

test("config store writes defaults when file is missing", async () => {
	const path = await makeTempPath("pi-ask-config-missing-");
	const store = new AskConfigStore(path);

	const result = await store.ensureLoaded();

	assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
	assert.deepEqual(
		JSON.parse(await readFile(path, "utf-8")),
		expectedConfigFile()
	);
	await rm(dirname(path), { force: true, recursive: true });
});

test("config store uses defaults when initial config creation fails", async () => {
	class FailingInitialSaveStore extends AskConfigStore {
		override save(_config: AskConfig | Partial<AskConfig>): Promise<AskConfig> {
			return Promise.reject(
				new Error("Unable to save ask config; edit it manually.")
			);
		}
	}
	const path = await makeTempPath("pi-ask-config-initial-save-failure-");
	const store = new FailingInitialSaveStore(path);

	const result = await store.ensureLoaded();

	assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
	assert.equal(result.notice?.kind, "warning");
	assert.equal(
		result.notice?.text,
		"Unable to save ask config; edit it manually."
	);
	await rm(dirname(path), { force: true, recursive: true });
});

test("config store writes full normalized config on save", async () => {
	const path = await makeTempPath("pi-ask-config-save-");
	const store = new AskConfigStore(path);

	await store.save({
		behaviour: {
			...DEFAULT_ASK_CONFIG.behaviour,
			autoSubmitWhenAnsweredWithoutNotes: true,
			showFooterHints: false,
		},
		keymaps: DEFAULT_ASK_CONFIG.keymaps,
	});

	const content = await readFile(path, "utf-8");
	assert.deepEqual(
		JSON.parse(content),
		expectedConfigFile({
			behaviour: {
				...DEFAULT_ASK_CONFIG.behaviour,
				autoSubmitWhenAnsweredWithoutNotes: true,
				showFooterHints: false,
			},
		})
	);
	await rm(dirname(path), { force: true, recursive: true });
});

test("config store preserves the background-only opt-in across saves and reloads", async () => {
	const path = await makeTempPath("pi-ask-config-background-only-");
	try {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({
				schemaVersion: 5,
				behaviour: { backgroundOnly: true },
			})
		);
		const store = new AskConfigStore(path);
		const config = await store.getConfig();
		assert.equal(config.behaviour.backgroundOnly, true);
		await store.save({
			...config,
			notifications: { ...config.notifications, enabled: false },
		});
		const reloaded = await new AskConfigStore(path).getConfig();
		assert.equal(reloaded.behaviour.backgroundOnly, true);
		assert.equal(reloaded.notifications.enabled, false);
	} finally {
		await rm(dirname(path), { force: true, recursive: true });
	}
});
test("config store preserves the history-tool opt-in through unrelated settings changes and reloads", async () => {
	const path = await makeTempPath("pi-ask-config-history-tools-");
	try {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({ schemaVersion: 5, behaviour: { historyTools: true } })
		);
		const store = new AskConfigStore(path);
		const config = await store.getConfig();
		assert.equal(config.behaviour.historyTools, true);
		await store.save({
			...config,
			notifications: { ...config.notifications, enabled: false },
		});
		const reloaded = await new AskConfigStore(path).getConfig();
		assert.equal(reloaded.behaviour.historyTools, true);
		assert.equal(reloaded.notifications.enabled, false);
	} finally {
		await rm(dirname(path), { force: true, recursive: true });
	}
});
test("config store reports friendly save failures", async () => {
	const path = await makeTempPath("pi-ask-config-save-failure-");
	await mkdir(path, { recursive: true });
	const store = new AskConfigStore(path);

	await assert.rejects(store.save(DEFAULT_ASK_CONFIG), SAVE_FAILURE_PATTERN);
	await rm(path, { force: true, recursive: true });
});

test("config store leaves broken json unchanged and loads defaults", async () => {
	const path = await makeTempPath("pi-ask-config-broken-");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, "{bad json", "utf-8");
	const store = new AskConfigStore(path);

	const result = await store.ensureLoaded();
	const dirEntries = await readdir(dirname(path));

	assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
	assert.equal(
		result.notice?.text,
		"Config was invalid or unsupported. Loaded defaults for this session and left the config file unchanged. Edit the config file or run /reload after fixing it."
	);
	assert.equal(
		dirEntries.some((entry) => entry.includes(".bak.json")),
		false
	);
	assert.equal(await readFile(path, "utf-8"), "{bad json");
	await rm(dirname(path), { force: true, recursive: true });
});

test("config store loads migrated config without rewriting", async () => {
	const path = await makeTempPath("pi-ask-config-current-");
	await mkdir(dirname(path), { recursive: true });
	const content = JSON.stringify({
		schemaVersion: 1,
		behaviour: {
			autoSubmitWhenAnsweredWithoutNotes: true,
			confirmDismissWhenDirty: true,
			doublePressReviewShortcuts: true,
			showFooterHints: false,
		},
		keymaps: DEFAULT_ASK_CONFIG.keymaps,
	});
	await writeFile(path, content);
	const store = new AskConfigStore(path);

	const result = await store.ensureLoaded();

	assert.equal(
		result.config.behaviour.autoSubmitWhenAnsweredWithoutNotes,
		true
	);
	assert.equal(result.config.behaviour.confirmDismissWhenDirty, true);
	assert.equal(result.config.behaviour.doublePressReviewShortcuts, true);
	assert.equal(result.config.behaviour.showFooterHints, false);
	assert.deepEqual(result.config.keymaps, DEFAULT_ASK_CONFIG.keymaps);
	assert.equal(await readFile(path, "utf-8"), content);
	await rm(dirname(path), { force: true, recursive: true });
});

test("renamed config ignores upstream files and leaves them untouched", async () => {
	const root = await import("node:fs/promises").then(({ mkdtemp }) =>
		mkdtemp(join(tmpdir(), "pi-agent-ask-config-"))
	);
	const oldPath = join(root, "extensions", "eko24ive-pi-ask.json");
	const legacyPath = join(root, "eko24ive-pi-ask.json");
	const path = join(root, "extensions", "pi-agent-ask.json");
	const oldContent = JSON.stringify({
		...expectedConfigFile(),
		behaviour: {
			...DEFAULT_ASK_CONFIG.behaviour,
			autoSubmitWhenAnsweredWithoutNotes: true,
		},
	});
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		await mkdir(dirname(oldPath), { recursive: true });
		await writeFile(oldPath, oldContent);
		await writeFile(legacyPath, oldContent);
		process.env.PI_CODING_AGENT_DIR = root;
		const result = await new AskConfigStore().ensureLoaded();
		assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
		assert.deepEqual(
			JSON.parse(await readFile(path, "utf8")),
			expectedConfigFile()
		);
		assert.equal(await readFile(oldPath, "utf8"), oldContent);
		assert.equal(await readFile(legacyPath, "utf8"), oldContent);
	} finally {
		if (previousAgentDir === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		await rm(root, { recursive: true, force: true });
	}
});

test("config store falls back only keymaps when configured keymaps are invalid", async () => {
	const path = await makeTempPath("pi-ask-config-invalid-keymaps-");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(
		path,
		JSON.stringify({
			schemaVersion: 1,
			behaviour: {
				autoSubmitWhenAnsweredWithoutNotes: true,
				confirmDismissWhenDirty: true,
				doublePressReviewShortcuts: true,
				showFooterHints: false,
			},
			keymaps: {
				cancel: "?",
				dismiss: "ctrl+c",
				toggle: "space",
				confirm: "enter",
				optionNote: "n",
				questionNote: "shift+n",
			},
		})
	);
	const store = new AskConfigStore(path);

	const result = await store.ensureLoaded();

	assert.equal(
		result.config.behaviour.autoSubmitWhenAnsweredWithoutNotes,
		true
	);
	assert.equal(result.config.behaviour.confirmDismissWhenDirty, true);
	assert.equal(result.config.behaviour.doublePressReviewShortcuts, true);
	assert.equal(result.config.behaviour.showFooterHints, false);
	assert.deepEqual(result.config.keymaps, DEFAULT_ASK_CONFIG.keymaps);
	assert.match(result.notice?.text ?? "", DEFAULT_KEYMAPS_NOTICE_PATTERN);
	await rm(dirname(path), { force: true, recursive: true });
});
async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) {
			throw new Error("Timed out waiting for the config store.");
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

test("config store picks up an edit made by another program and tells open forms", async () => {
	const path = await makeTempPath("pi-ask-config-external-");
	const store = new AskConfigStore(path);
	try {
		const seen: boolean[] = [];
		await store.ensureLoaded();
		store.subscribe((config) => {
			seen.push(config.behaviour.showFooterHints);
		});

		await writeFile(
			path,
			JSON.stringify({
				...expectedConfigFile(),
				behaviour: { ...DEFAULT_ASK_CONFIG.behaviour, showFooterHints: false },
				futureField: { keep: true },
			})
		);
		await waitFor(() => seen.length > 0);

		assert.deepEqual(seen, [false]);
		assert.equal((await store.getConfig()).behaviour.showFooterHints, false);
		// Reading never writes: the other program's file is exactly what it wrote.
		assert.deepEqual(JSON.parse(await readFile(path, "utf-8")).futureField, {
			keep: true,
		});
	} finally {
		store.dispose();
		await rm(dirname(path), { force: true, recursive: true });
	}
});

test("config store notices an edit when the config is asked for, without a watcher", async () => {
	const path = await makeTempPath("pi-ask-config-external-ask-");
	const store = new AskConfigStore(path);
	try {
		await store.ensureLoaded();
		store.dispose();
		await writeFile(
			path,
			JSON.stringify({
				...expectedConfigFile(),
				notifications: { enabled: false, channels: ["osc9"] },
			})
		);

		const { config } = await store.ensureLoaded();

		assert.equal(config.notifications.enabled, false);
		assert.deepEqual(config.notifications.channels, ["osc9"]);
	} finally {
		await rm(dirname(path), { force: true, recursive: true });
	}
});

test("a config set in memory is not replaced by a file the store never read", async () => {
	const path = await makeTempPath("pi-ask-config-memory-");
	const store = new AskConfigStore(path);
	try {
		await writeFile(path, JSON.stringify(expectedConfigFile()));
		store.setConfig({
			...DEFAULT_ASK_CONFIG,
			behaviour: { ...DEFAULT_ASK_CONFIG.behaviour, showFooterHints: false },
		});

		assert.equal((await store.getConfig()).behaviour.showFooterHints, false);
	} finally {
		store.dispose();
		await rm(dirname(path), { force: true, recursive: true });
	}
});

test("config store keeps the loaded settings when an external edit is unreadable", async () => {
	const path = await makeTempPath("pi-ask-config-external-bad-");
	const store = new AskConfigStore(path);
	try {
		await store.ensureLoaded();
		store.dispose();
		await writeFile(path, "{bad json");

		const result = await store.ensureLoaded();

		assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
		assert.match(result.notice?.text ?? "", /cannot read/);
		assert.equal(await readFile(path, "utf-8"), "{bad json");

		await writeFile(path, JSON.stringify(expectedConfigFile()));
		assert.equal((await store.ensureLoaded()).notice, undefined);
	} finally {
		await rm(dirname(path), { force: true, recursive: true });
	}
});

test("config store does not announce its own save as an external edit", async () => {
	const path = await makeTempPath("pi-ask-config-own-save-");
	const store = new AskConfigStore(path);
	try {
		await store.ensureLoaded();
		let calls = 0;
		store.subscribe(() => {
			calls += 1;
		});
		await store.save({
			...DEFAULT_ASK_CONFIG,
			notifications: { ...DEFAULT_ASK_CONFIG.notifications, enabled: false },
		});
		await new Promise((resolve) => setTimeout(resolve, 400));

		assert.equal(calls, 1);
	} finally {
		store.dispose();
		await rm(dirname(path), { force: true, recursive: true });
	}
});
