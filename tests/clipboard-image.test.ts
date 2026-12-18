import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { readClipboardImage } from "../src/clipboard-image.ts";

const absolutePowerShell =
	"/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

test("a trimmed WSL environment reads an image through Windows PowerShell", async () => {
	const calls: string[] = [];
	let imagePath = "";
	const image = await readClipboardImage({
		platform: "linux",
		env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
		readVersion: () => "Linux version 6.6.87.2-microsoft-standard-WSL2",
		command: async (program, args) => {
			calls.push(program);
			if (program === "wslpath") {
				imagePath = args[1];
				return Buffer.from("C:\\image.png\n");
			}
			if (program === absolutePowerShell) {
				await writeFile(imagePath, Buffer.from("image bytes"));
				return Buffer.from("ok\n");
			}
			return;
		},
	});
	assert.equal(image?.mimeType, "image/png");
	assert.equal(image?.data, Buffer.from("image bytes").toString("base64"));
	assert.deepEqual(calls, ["wl-paste", "xclip", "wslpath", absolutePowerShell]);
});

test("WSL tries alternate PowerShell executables and preserves an empty clipboard", async () => {
	const calls: string[] = [];
	const image = await readClipboardImage({
		platform: "linux",
		env: Object.fromEntries([["WSLENV", "example"]]),
		readVersion: () => "Linux",
		command: (program) => {
			calls.push(program);
			if (program === "wslpath") {
				return Promise.resolve(Buffer.from("C:\\image.png"));
			}
			if (program === "pwsh.exe") {
				return Promise.resolve(Buffer.from("empty"));
			}
			return Promise.resolve(undefined);
		},
	});
	assert.equal(image, null);
	assert.deepEqual(calls, [
		"wl-paste",
		"xclip",
		"wslpath",
		absolutePowerShell,
		"powershell.exe",
		"pwsh.exe",
	]);
});

test("native Linux uses the offered Wayland image without invoking Windows", async () => {
	const calls: string[] = [];
	const image = await readClipboardImage({
		platform: "linux",
		env: Object.fromEntries([["WAYLAND_DISPLAY", "wayland-0"]]),
		readVersion: () => "Linux version 6.8",
		command: (program, args) => {
			calls.push(program);
			return Promise.resolve(
				Buffer.from(args[0] === "--list-types" ? "image/jpeg\n" : "jpeg bytes")
			);
		},
	});
	assert.equal(image?.mimeType, "image/jpeg");
	assert.equal(image?.data, Buffer.from("jpeg bytes").toString("base64"));
	assert.deepEqual(calls, ["wl-paste", "wl-paste"]);
});

test("native Linux falls back to X11 when Wayland is unavailable", async () => {
	const calls: string[] = [];
	const image = await readClipboardImage({
		platform: "linux",
		env: Object.fromEntries([["WAYLAND_DISPLAY", "wayland-0"]]),
		readVersion: () => {
			throw new Error("unavailable");
		},
		command: (program, args) => {
			calls.push(program);
			if (program === "wl-paste") {
				return Promise.resolve(undefined);
			}
			return Promise.resolve(
				Buffer.from(args.includes("TARGETS") ? "image/png\n" : "png bytes")
			);
		},
	});
	assert.equal(image?.data, Buffer.from("png bytes").toString("base64"));
	assert.deepEqual(calls, ["wl-paste", "xclip", "xclip"]);
});
