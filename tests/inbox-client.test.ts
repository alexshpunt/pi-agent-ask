import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inboxEnabled } from "../src/inbox-client.ts";

test("only enables a machine with an Inbox on or previously run", async () => {
	const root = await mkdtemp(join(tmpdir(), "ask-inbox-gate-"));
	try {
		assert.equal(await inboxEnabled(root), false);
		await mkdir(join(root, "inbox"));
		await writeFile(join(root, "inbox", "inbox.json"), "{}");
		assert.equal(await inboxEnabled(root), true);
		await writeFile(join(root, "inbox", "turned-on"), '{"on":false}');
		assert.equal(await inboxEnabled(root), false);
		await writeFile(join(root, "inbox", "turned-on"), '{"on":true}');
		assert.equal(await inboxEnabled(root), true);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
