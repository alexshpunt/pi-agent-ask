import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { ASK_IMAGE_LIMITS, ImageStage } from "../src/gui-bridge-images.ts";
import { imageSize } from "../src/image-size.ts";
import { type Json, open, setup } from "./fixtures/gui-bridge-hub.ts";

/** Split base64 into the bridge's chunks and stage each one through the real socket. */
function chunksOf(bytes: Buffer): string[] {
	const text = bytes.toString("base64");
	const out: string[] = [];
	for (let at = 0; at < text.length; at += ASK_IMAGE_LIMITS.chunk) {
		out.push(text.slice(at, at + ASK_IMAGE_LIMITS.chunk));
	}
	return out;
}

async function stage(
	ctx: Awaited<ReturnType<typeof setup>>,
	flowId: string,
	imageId: string,
	bytes: Buffer,
	mimeType = "image/png"
): Promise<Json> {
	const chunks = chunksOf(bytes);
	let reply: Json = {};
	for (const [index, data] of chunks.entries()) {
		reply = await ctx.hub.request("image", {
			flowId,
			imageId,
			mimeType,
			index,
			count: chunks.length,
			data,
		});
		assert.equal(reply.ok, true, JSON.stringify(reply));
	}
	return reply.result;
}

async function openFlow(ctx: Awaited<ReturnType<typeof setup>>) {
	const pending = open(ctx);
	await ctx.hub.until(() => ctx.hub.last("flow") !== undefined, "the flow");
	return {
		pending,
		flowId: (ctx.hub.last("flow") as Json).flow.flowId as string,
	};
}

test("a staged image of several chunks reaches the real answer byte for byte, and the flow lists it", async () => {
	const ctx = await setup();
	const { pending, flowId } = await openFlow(ctx);
	const bytes = randomBytes(300_000);
	const result = await stage(ctx, flowId, "img-1", bytes);
	assert.equal(result.complete, true);
	assert.equal(result.bytes, bytes.length);
	assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
	// The flow record names the staged image, with no data in it.
	await ctx.hub.until(
		() => (ctx.hub.last("flow") as Json).flow.images?.[0]?.id === "img-1",
		"the staged list"
	);
	const listed = (ctx.hub.last("flow") as Json).flow.images[0];
	assert.deepEqual(Object.keys(listed).sort(), [
		"bytes",
		"id",
		"mimeType",
		"sha256",
	]);
	const submit = await ctx.hub.request("submit", {
		flowId,
		opId: "s",
		response: {
			kind: "answer",
			answers: {
				size: {
					values: [],
					customImages: [{ id: "img-1", mimeType: "image/png", staged: true }],
				},
				color: { values: ["blue"] },
			},
		},
	});
	assert.equal(submit.ok, true, JSON.stringify(submit));
	const answered = await pending;
	assert.equal(
		Buffer.from(
			answered.answers.size.customImages?.[0].data ?? "",
			"base64"
		).equals(bytes),
		true
	);
	assert.equal(answered.answers.size.customImages?.[0].mimeType, "image/png");
	await ctx.stop();
});

test("an image is read back in chunks, a repeated chunk is a repeat and a different one is a conflict", async () => {
	const ctx = await setup();
	const { pending, flowId } = await openFlow(ctx);
	const bytes = randomBytes(150_000);
	const chunks = chunksOf(bytes);
	const put = (index: number, data = chunks[index]) =>
		ctx.hub.request("image", {
			flowId,
			imageId: "a",
			mimeType: "image/png",
			index,
			count: chunks.length,
			data,
		});
	assert.equal((await put(0)).ok, true);
	assert.equal((await put(0)).ok, true, "the same chunk again is acknowledged");
	const other = (await put(0, `${"A".repeat(ASK_IMAGE_LIMITS.chunk)}`)) as Json;
	assert.equal(other.error.code, "conflict");
	for (let index = 1; index < chunks.length; index++) {
		assert.equal((await put(index)).ok, true);
	}
	assert.equal(
		(await put(chunks.length - 1)).ok,
		true,
		"a lost reply to the final chunk can be answered again"
	);
	let text = "";
	let total = Number.POSITIVE_INFINITY;
	while (text.length < total) {
		const read = await ctx.hub.request("image-read", {
			flowId,
			imageId: "a",
			offset: text.length,
		});
		assert.equal(read.ok, true);
		assert.ok(read.result.data.length <= ASK_IMAGE_LIMITS.chunk);
		total = read.result.total;
		text += read.result.data;
		assert.equal(read.result.mimeType, "image/png");
	}
	assert.equal(Buffer.from(text, "base64").equals(bytes), true);
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

test("a submit with an image that is not whole is refused as incomplete and the flow stays open", async () => {
	const ctx = await setup();
	const { pending, flowId } = await openFlow(ctx);
	const chunks = chunksOf(randomBytes(100_000));
	await ctx.hub.request("image", {
		flowId,
		imageId: "half",
		mimeType: "image/png",
		index: 0,
		count: chunks.length,
		data: chunks[0],
	});
	const answers = (id: string) => ({
		color: { values: ["blue"] },
		size: {
			values: [],
			noteImages: [{ id, mimeType: "image/png", staged: true }],
			note: "n",
		},
	});
	for (const id of ["half", "never-sent"]) {
		const reply = await ctx.hub.request("submit", {
			flowId,
			opId: `s-${id}`,
			response: { kind: "answer", answers: answers(id) },
		});
		assert.equal(reply.error.code, "incomplete");
		assert.deepEqual(reply.error.imageIds, [id]);
	}
	assert.equal(
		(await ctx.hub.request("state", { flowId })).result.status,
		"open"
	);
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

test("a dropped image is gone, and a closed flow forgets its staged images", async () => {
	const ctx = await setup();
	const { pending, flowId } = await openFlow(ctx);
	await stage(ctx, flowId, "gone", randomBytes(1000));
	assert.equal(
		(await ctx.hub.request("image-drop", { flowId, imageId: "gone" })).result
			.dropped,
		true
	);
	assert.equal(
		(await ctx.hub.request("image-drop", { flowId, imageId: "gone" })).result
			.dropped,
		false,
		"dropping twice is harmless"
	);
	assert.equal(
		(await ctx.hub.request("image-read", { flowId, imageId: "gone" })).error
			.code,
		"not-found"
	);
	await stage(ctx, flowId, "kept", randomBytes(1000));
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	const late = await ctx.hub.request("image-read", { flowId, imageId: "kept" });
	assert.equal(late.error.code, "closed");
	await ctx.stop();
});

test("a staged image survives the extension's reconnect in the next snapshot, without its data", async () => {
	const ctx = await setup();
	const { pending, flowId } = await openFlow(ctx);
	await stage(ctx, flowId, "keep", randomBytes(2000));
	const before = ctx.hub.records.filter(
		(record) => record.type === "snapshot"
	).length;
	ctx.hub.socket?.destroy();
	await ctx.hub.until(
		() =>
			ctx.hub.records.filter((record) => record.type === "snapshot").length >
			before,
		"the new snapshot"
	);
	const snapshot = ctx.hub.last("snapshot") as Json;
	assert.equal(snapshot.flows[0].images[0].id, "keep");
	assert.equal(JSON.stringify(snapshot).includes("data"), false);
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	await ctx.stop();
});

/** A real 3x2 PNG header (signature, IHDR) with the rest of the file filled in: enough for the size reader. */
function pngBytes(width: number, height: number, extra = 40): Buffer {
	const header = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
	header.writeUInt32BE(13, 8);
	header.write("IHDR", 12, "ascii");
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	return Buffer.concat([header, randomBytes(extra)]);
}

test("image-paste reads the clipboard once per image id, stages it with its size and lists it in the flow", async () => {
	const png = pngBytes(3, 2);
	let reads = 0;
	const ctx = await setup("session-1", () => {
		reads++;
		return Promise.resolve({
			id: "ignored",
			mimeType: "image/png",
			data: png.toString("base64"),
		});
	});
	const { pending, flowId } = await openFlow(ctx);
	const first = await ctx.hub.request("image-paste", { flowId, imageId: "p1" });
	assert.equal(first.ok, true, JSON.stringify(first));
	assert.deepEqual(first.result.image, {
		id: "p1",
		mimeType: "image/png",
		bytes: png.length,
		sha256: createHash("sha256").update(png).digest("hex"),
		width: 3,
		height: 2,
	});
	const again = await ctx.hub.request("image-paste", { flowId, imageId: "p1" });
	assert.deepEqual(again.result, first.result);
	assert.equal(
		reads,
		1,
		"a lost reply is answered without reading the clipboard again"
	);
	await ctx.hub.until(
		() => (ctx.hub.last("flow") as Json).flow.images?.[0]?.width === 3,
		"the size in the flow record"
	);
	const submit = await ctx.hub.request("submit", {
		flowId,
		opId: "s",
		response: {
			kind: "answer",
			answers: {
				color: { values: ["blue"] },
				size: {
					values: [],
					customImages: [{ id: "p1", mimeType: "image/png", staged: true }],
				},
			},
		},
	});
	assert.equal(submit.ok, true, JSON.stringify(submit));
	const answered = await pending;
	assert.equal(
		Buffer.from(
			answered.answers.size.customImages?.[0].data ?? "",
			"base64"
		).equals(png),
		true
	);
	await ctx.stop();
});

test("image-paste says so when the clipboard holds no image, fails honestly and refuses a closed flow", async () => {
	let mode: "none" | "boom" | "bad" = "none";
	const ctx = await setup("session-1", () => {
		if (mode === "boom") {
			return Promise.reject(new Error("Image clipboard is unavailable."));
		}
		return Promise.resolve(
			mode === "bad"
				? { id: "x", mimeType: "image/svg+xml", data: "AAAA" }
				: null
		);
	});
	const { pending, flowId } = await openFlow(ctx);
	assert.equal(
		(await ctx.hub.request("image-paste", { flowId, imageId: "a" })).error.code,
		"no-image"
	);
	mode = "boom";
	const failed = await ctx.hub.request("image-paste", { flowId, imageId: "a" });
	assert.equal(failed.error.code, "clipboard-failed");
	assert.match(failed.error.message, /unavailable/);
	mode = "bad";
	assert.equal(
		(await ctx.hub.request("image-paste", { flowId, imageId: "a" })).error.code,
		"bad-request"
	);
	await ctx.hub.request("cancel", { flowId, opId: "c" });
	await pending;
	assert.equal(
		(await ctx.hub.request("image-paste", { flowId, imageId: "b" })).error.code,
		"closed"
	);
	await ctx.stop();
});

test("the header size of PNG, GIF, WebP and JPEG is read; anything else has none", () => {
	assert.deepEqual(imageSize(pngBytes(640, 480), "image/png"), {
		width: 640,
		height: 480,
	});
	const gif = Buffer.alloc(20);
	gif.write("GIF89a", 0, "ascii");
	gif.writeUInt16LE(17, 6);
	gif.writeUInt16LE(9, 8);
	assert.deepEqual(imageSize(gif, "image/gif"), { width: 17, height: 9 });
	const webp = Buffer.alloc(40);
	webp.write("RIFF", 0, "ascii");
	webp.write("WEBP", 8, "ascii");
	webp.write("VP8X", 12, "ascii");
	webp.writeUIntLE(100 - 1, 24, 3);
	webp.writeUIntLE(50 - 1, 27, 3);
	assert.deepEqual(imageSize(webp, "image/webp"), { width: 100, height: 50 });
	const lossless = Buffer.alloc(40);
	lossless.write("RIFF", 0, "ascii");
	lossless.write("WEBP", 8, "ascii");
	lossless.write("VP8L", 12, "ascii");
	lossless[20] = 0x2f;
	lossless.writeUInt32LE(300 - 1 + (200 - 1) * 16_384, 21);
	assert.deepEqual(imageSize(lossless, "image/webp"), {
		width: 300,
		height: 200,
	});
	// A JPEG with an APP0 segment before the frame header.
	const jpeg = Buffer.from([
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b,
		0x08, 0x01, 0x40, 0x00, 0xf0, 0x01, 0x01, 0x11, 0x00,
	]);
	assert.deepEqual(imageSize(jpeg, "image/jpeg"), { width: 240, height: 320 });
	assert.equal(
		imageSize(Buffer.from("nope nope nope nope nope"), "image/png"),
		undefined
	);
	assert.equal(imageSize(Buffer.alloc(4), "image/png"), undefined);
});

test("the stage refuses bad chunks, unsupported types and too much", () => {
	const stage = new ImageStage();
	const base = {
		imageId: "x",
		mimeType: "image/png",
		index: 0,
		count: 1,
		data: "AAAA",
	};
	const code = (fields: Json, flow = "f") => {
		const outcome = stage.put(flow, { ...base, ...fields }) as Json;
		return outcome.error?.code;
	};
	assert.equal(code({ imageId: "../x" }), "bad-request");
	assert.equal(code({ mimeType: "image/svg+xml" }), "bad-request");
	assert.equal(code({ data: "A" }), "bad-request");
	assert.equal(code({ data: "AA*A" }), "bad-request");
	assert.equal(code({ index: 1 }), "bad-request");
	assert.equal(code({ count: ASK_IMAGE_LIMITS.chunks + 1 }), "bad-request");
	assert.equal(
		code({ count: 2, data: "AAAA" }),
		"bad-request",
		"a short chunk that is not the last one"
	);
	assert.equal(code({ data: "AAAA" }), undefined);
	assert.equal(code({ data: "AAAA", mimeType: "image/gif" }), "conflict");
	for (let n = 0; n < ASK_IMAGE_LIMITS.imagesPerFlow; n++) {
		stage.put("g", { ...base, imageId: `i${n}` });
	}
	assert.equal(code({ imageId: "one-more" }, "g"), "too-many");
	assert.deepEqual(stage.probe("nobody"), { images: 0, complete: 0, chars: 0 });
	// An image over 8 MiB is refused when its last chunk completes it.
	const oversize = new ImageStage();
	const full = "A".repeat(ASK_IMAGE_LIMITS.chunk);
	const count = ASK_IMAGE_LIMITS.chunks;
	let outcome: Json = {};
	for (let index = 0; index < count; index++) {
		outcome = oversize.put("big", {
			...base,
			imageId: "big",
			index,
			count,
			data: full,
		}) as Json;
	}
	assert.equal(outcome.error?.code, "too-large");
	assert.equal(oversize.probe("big").images, 0);
});
