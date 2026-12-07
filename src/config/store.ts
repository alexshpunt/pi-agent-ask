import { type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_ASK_CONFIG,
	normalizeAskConfig,
	toAskConfigFileV5,
} from "./defaults.ts";
import { AskConfigMigrationError, migrateAskConfig } from "./migrate.ts";
import type { AskConfig } from "./schema.ts";

const INVALID_CONFIG_NOTICE =
	"Config was invalid or unsupported. Loaded defaults for this session and left the config file unchanged. Edit the config file or run /reload after fixing it.";
const MIGRATION_FAILED_NOTICE =
	"Config migration failed. Loaded defaults for this session and left the config file unchanged. Edit the config file or run /reload after fixing it.";
const EXTERNAL_INVALID_NOTICE =
	"The config file changed to something this extension cannot read, so the settings it loaded earlier stay in use. Fix the file or run /reload.";
const EXTERNAL_RELOAD_DELAY_MS = 150;

export interface AskConfigNotice {
	kind: "error" | "warning" | "success";
	text: string;
}

interface AskConfigLoadResult {
	config: AskConfig;
	notice?: AskConfigNotice;
}

export class AskConfigStore {
	private config?: AskConfig;
	private loadPromise?: Promise<AskConfigLoadResult>;
	private notice?: AskConfigNotice;
	private readonly listeners = new Set<(config: AskConfig) => void>();
	private readonly configPath: string;
	/** Size and modification time of the file this store last read or wrote. */
	private signature?: string;
	/** True once the loaded config came from, or was saved to, the file, so the signature means something. */
	private tracking = false;
	private watcher?: FSWatcher;
	private reloadTimer?: ReturnType<typeof setTimeout>;

	constructor(configPath?: string) {
		this.configPath = configPath ?? getAskConfigPath();
	}

	subscribe(onChange: (config: AskConfig) => void): () => void {
		this.listeners.add(onChange);
		return () => {
			this.listeners.delete(onChange);
		};
	}

	async ensureLoaded(): Promise<AskConfigLoadResult> {
		if (this.config) {
			// Another program (Herdr Settings) may have edited the file since it was read.
			await this.reloadIfChanged();
			return { config: this.config, notice: this.notice };
		}
		if (!this.loadPromise) {
			this.loadPromise = this.loadFromDisk();
		}
		const result = await this.loadPromise;
		this.config = result.config;
		this.notice = result.notice;
		this.loadPromise = undefined;
		this.signature ??= await this.readSignature();
		this.tracking = true;
		this.startWatching();
		return result;
	}

	/** Stop watching the file. The store keeps working; it then notices edits only when it is asked for the config. */
	dispose(): void {
		clearTimeout(this.reloadTimer);
		this.watcher?.close();
		this.watcher = undefined;
	}

	/**
	 * Read the file again when somebody else changed it, and tell open forms. A file this extension cannot read
	 * keeps the settings already in use and leaves the file alone. Never writes.
	 */
	async reloadIfChanged(): Promise<boolean> {
		if (!this.tracking) {
			// The config was set in memory and never read from or written to the file: nothing to compare with.
			return false;
		}
		const signature = await this.readSignature();
		if (signature === this.signature) {
			return false;
		}
		this.signature = signature;
		let content: string | undefined;
		try {
			content = await this.readDiskConfig();
		} catch {
			return false;
		}
		if (content === undefined) {
			return false;
		}
		const parsed = parseJson(content);
		const loaded = parsed.ok ? this.loadParsedConfig(parsed.value) : undefined;
		const unreadable =
			!loaded ||
			loaded.notice?.text === INVALID_CONFIG_NOTICE ||
			loaded.notice?.text === MIGRATION_FAILED_NOTICE;
		if (unreadable) {
			this.notice = { kind: "error", text: EXTERNAL_INVALID_NOTICE };
			return false;
		}
		const changed =
			JSON.stringify(normalizeAskConfig(loaded.config)) !==
			JSON.stringify(this.config);
		if (changed) {
			this.setConfig(loaded.config);
		}
		this.notice = loaded.notice;
		return changed;
	}

	async getConfig(): Promise<AskConfig> {
		return (await this.ensureLoaded()).config;
	}

	async save(config: AskConfig | Partial<AskConfig>): Promise<AskConfig> {
		const normalized = normalizeAskConfig(config);
		const content = JSON.stringify(
			toAskConfigFileV5(normalized),
			null,
			2
		).concat("\n");
		try {
			await mkdir(dirname(this.configPath), { recursive: true });
			await writeFile(this.configPath, content, "utf-8");
		} catch (error) {
			throw createConfigSaveError(this.configPath, error);
		}
		this.signature = await this.readSignature();
		this.tracking = true;
		this.setConfig(normalized);
		return normalized;
	}

	private async readSignature(): Promise<string | undefined> {
		try {
			const info = await stat(this.configPath);
			return `${info.size}:${info.mtimeMs}`;
		} catch {
			return;
		}
	}

	private startWatching(): void {
		if (this.watcher) {
			return;
		}
		const name = basename(this.configPath);
		try {
			this.watcher = watch(
				dirname(this.configPath),
				{ persistent: false },
				(_event, file) => {
					if (file && file !== name) {
						return;
					}
					clearTimeout(this.reloadTimer);
					this.reloadTimer = setTimeout(() => {
						this.reloadIfChanged().catch(() => undefined);
					}, EXTERNAL_RELOAD_DELAY_MS);
					this.reloadTimer.unref?.();
				}
			);
			this.watcher.on("error", () => this.dispose());
		} catch {
			// A folder that cannot be watched: edits are still noticed when the config is next asked for.
		}
	}

	setConfig(config: AskConfig): void {
		this.config = normalizeAskConfig(config);
		this.notice = undefined;
		for (const listener of this.listeners) {
			listener(this.config);
		}
	}

	private async loadFromDisk(): Promise<AskConfigLoadResult> {
		const content = await this.readDiskConfig();
		if (content === undefined) {
			return this.loadMissingConfig();
		}

		const parsed = parseJson(content);
		if (!parsed.ok) {
			return this.loadDefaultsWithNotice(INVALID_CONFIG_NOTICE);
		}

		return this.loadParsedConfig(parsed.value);
	}

	private readDiskConfig(): Promise<string | undefined> {
		return readConfigFileIfPresent(this.configPath);
	}

	private async loadMissingConfig(): Promise<AskConfigLoadResult> {
		const config = normalizeAskConfig(DEFAULT_ASK_CONFIG);
		try {
			await this.save(config);
			return { config };
		} catch (saveError) {
			return {
				config,
				notice: {
					kind: "warning",
					text: getErrorMessage(saveError),
				},
			};
		}
	}

	private loadParsedConfig(parsed: unknown): AskConfigLoadResult {
		try {
			const migrated = migrateAskConfig(parsed);
			return {
				config: migrated.config,
				notice: migrated.notice
					? {
							kind: "error",
							text: migrated.notice,
						}
					: undefined,
			};
		} catch (error) {
			if (error instanceof AskConfigMigrationError) {
				return this.loadDefaultsWithNotice(
					error.reason === "migration_failed"
						? MIGRATION_FAILED_NOTICE
						: INVALID_CONFIG_NOTICE
				);
			}
			throw error;
		}
	}

	private loadDefaultsWithNotice(text: string): AskConfigLoadResult {
		return {
			config: normalizeAskConfig(DEFAULT_ASK_CONFIG),
			notice: {
				kind: "error",
				text,
			},
		};
	}
}

let askConfigStore: AskConfigStore | undefined;

export function getAskConfigStore(): AskConfigStore {
	askConfigStore ??= new AskConfigStore();
	return askConfigStore;
}

export function resetAskConfigStore(): void {
	askConfigStore?.dispose();
	askConfigStore = undefined;
}

export function getAskConfigPath(): string {
	return join(getAgentDir(), "extensions", "pi-agent-ask.json");
}

function createConfigSaveError(path: string, error: unknown): Error {
	const detail = getErrorMessage(error);
	return new Error(
		`Unable to save ask config at ${path}. The file may be read-only or managed outside pi-agent-ask; edit it manually and run /reload. ${detail}`
	);
}

function parseJson(
	content: string
): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(content) };
	} catch {
		return { ok: false };
	}
}

async function readConfigFileIfPresent(
	path: string
): Promise<string | undefined> {
	try {
		return await readFile(path, "utf-8");
	} catch (error) {
		if (isMissingFileError(error)) {
			return;
		}
		throw error;
	}
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isMissingFileError(error: unknown): boolean {
	return (
		!!error &&
		typeof error === "object" &&
		"code" in error &&
		error.code === "ENOENT"
	);
}
