import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { ASK_IMAGE_LIMITS, ImageStage } from "../src/gui-bridge-images.ts";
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
