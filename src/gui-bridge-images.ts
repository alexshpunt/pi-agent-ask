import { createHash, randomUUID } from "node:crypto";
import { imageSize } from "./image-size.ts";

/**
 * Staged answer images of the GUI bridge (LPT-2301, ask bridge v1 "Images").
 *
 * One view request is a single line of at most 128 KiB, so an image of up to 8 MiB travels in chunks of at most
 * 64 KiB of base64. The `image` call stages one chunk, keyed by `(flowId, imageId)`; a chunk is idempotent by its
 * index. `submit` then names an image as `{ id, mimeType, staged: true }` and the bridge assembles it from here.
 * `image-read` hands the bytes back in the same chunks (a view that restarted draws its thumbnails from it) and
 * `image-drop` frees one. Staged images live only in memory, only until their flow closes, and are never part of
 * a draft, a `state` reply or a log; a snapshot carries `{ id, mimeType, bytes, sha256 }` and nothing else.
 */
export const ASK_IMAGE_LIMITS = {
	/** Base64 characters of one chunk. A multiple of 4, so every chunk decodes on its own. */
	chunk: 64 * 1024,
	/** Decoded bytes of one image (the shared validation's limit). */
	imageBytes: 8 * 1024 * 1024,
	/** The most chunks of one image: 8 MiB as base64 in 64 KiB pieces. */
	chunks: Math.ceil((Math.ceil((8 * 1024 * 1024) / 3) * 4) / (64 * 1024)),
	/** Images staged at once for one flow (five editors of five, with room for replaced ones). */
	imagesPerFlow: 60,
	/** Base64 characters staged at once for one flow: twice the 24 MiB of an answer, so replacing an image never hits it. */
	flowChars: Math.ceil((2 * 24 * 1024 * 1024) / 3) * 4,
} as const;

const MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BASE64_CHUNK = /^[A-Za-z0-9+/]+={0,2}$/;

type Json = Record<string, unknown>;

export interface StagedImageInfo {
	bytes: number;
	/** Pixel size, when the header could be read. */
	height?: number;
	id: string;
	mimeType: string;
	sha256: string;
	width?: number;
}

interface Staged {
	chars: number;
	chunks: Map<number, string>;
	complete?: {
		bytes: number;
		data: string;
		height?: number;
		sha256: string;
		width?: number;
	};
	count: number;
	mimeType: string;
}

export type StageOutcome = { error: Json } | { result: Json };

const error = (
	code: string,
	message: string,
	extra: Json = {}
): { error: Json } => ({
	error: { code, message, ...extra },
});

/** The staged images of every open flow of one bridge. */
export class ImageStage {
	private readonly flows = new Map<string, Map<string, Staged>>();

	/** Facts for tests and probes; never image data. */
	probe(flowId: string): { chars: number; complete: number; images: number } {
		const images = [...(this.flows.get(flowId)?.values() ?? [])];
		return {
			images: images.length,
			complete: images.filter((image) => image.complete).length,
			chars: images.reduce((sum, image) => sum + image.chars, 0),
		};
	}

	/** The completed images of a flow, for its wire record. */
	list(flowId: string): StagedImageInfo[] {
		const out: StagedImageInfo[] = [];
		for (const [id, image] of this.flows.get(flowId) ?? []) {
			if (image.complete) {
				out.push({
					id,
					mimeType: image.mimeType,
					bytes: image.complete.bytes,
					sha256: image.complete.sha256,
					...(image.complete.width
						? { width: image.complete.width, height: image.complete.height }
						: {}),
				});
			}
		}
		return out;
	}

	/** Forget everything of a flow: it closed. */
	clear(flowId: string): void {
		this.flows.delete(flowId);
	}

	/** Stage one chunk. The result says how many chunks of the image arrived and whether it is complete. */
	put(flowId: string, request: Json): StageOutcome & { changed?: boolean } {
		const chunk = parseChunk(request);
		if ("error" in chunk) {
			return chunk;
		}
		let images = this.flows.get(flowId);
		if (!images) {
			images = new Map();
			this.flows.set(flowId, images);
		}
		let image = images.get(chunk.id);
		if (!image) {
			if (images.size >= ASK_IMAGE_LIMITS.imagesPerFlow) {
				return error("too-many", "Too many images are staged for this form");
			}
			image = {
				mimeType: chunk.mimeType,
				count: chunk.count,
				chunks: new Map(),
				chars: 0,
			};
			images.set(chunk.id, image);
		} else if (
			image.mimeType !== chunk.mimeType ||
			image.count !== chunk.count
		) {
			return error("conflict", "The image was staged with other parameters");
		}
		const repeat = this.repeatOf(image, chunk);
		if (repeat) {
			return repeat;
		}
		if (this.chars(images) + chunk.data.length > ASK_IMAGE_LIMITS.flowChars) {
			this.discardIfEmpty(images, chunk.id, image);
			return error(
				"too-large",
				"Too many image bytes are staged for this form"
			);
		}
		image.chunks.set(chunk.index, chunk.data);
		image.chars += chunk.data.length;
		if (image.chunks.size < image.count) {
			return { result: this.report(image) };
		}
		const done = this.assemble(image);
		if ("error" in done) {
			images.delete(chunk.id);
			return done;
		}
		image.complete = done.complete;
		// The pieces are dropped once the image is whole: only the joined text stays.
		image.chunks = new Map();
		image.chars = done.complete.data.length;
		return { result: this.report(image), changed: true };
	}

	/** The reply to a chunk that is staged already: the same bytes are a repeat (a lost reply), others a conflict. */
	private repeatOf(image: Staged, chunk: Chunk): StageOutcome | undefined {
		let staged: string | undefined = image.chunks.get(chunk.index);
		if (staged === undefined && image.complete) {
			const from = chunk.index * ASK_IMAGE_LIMITS.chunk;
			staged = image.complete.data.slice(from, from + chunk.data.length);
		}
		if (staged === undefined) {
			return;
		}
		return staged === chunk.data
			? { result: this.report(image) }
			: error("conflict", "The chunk differs from the one staged");
	}

	/** Read the staged image back in chunks of base64: `offset` is a multiple of 4. */
	read(flowId: string, request: Json): StageOutcome {
		const id = typeof request.imageId === "string" ? request.imageId : "";
		const image = this.flows.get(flowId)?.get(id);
		if (!image?.complete) {
			return error("not-found", "No such image");
		}
		const offset = Number(request.offset ?? 0);
		const wanted = Number(request.limit ?? ASK_IMAGE_LIMITS.chunk);
		if (!(Number.isInteger(offset) && offset >= 0 && offset % 4 === 0)) {
			return error("bad-request", "Bad range");
		}
		const limit = Math.min(
			Number.isInteger(wanted) && wanted >= 4
				? wanted - (wanted % 4)
				: ASK_IMAGE_LIMITS.chunk,
			ASK_IMAGE_LIMITS.chunk
		);
		const data = image.complete.data.slice(offset, offset + limit);
		return {
			result: {
				data,
				from: offset,
				total: image.complete.data.length,
				mimeType: image.mimeType,
				bytes: image.complete.bytes,
				sha256: image.complete.sha256,
			},
		};
	}

	/** Forget one staged image (the reader removed it). The same call again is harmless. */
	drop(flowId: string, request: Json): { changed: boolean; result: Json } {
		const id = typeof request.imageId === "string" ? request.imageId : "";
		const images = this.flows.get(flowId);
		const image = images?.get(id);
		if (!(images && image)) {
			return { result: { dropped: false }, changed: false };
		}
		images.delete(id);
		return { result: { dropped: true }, changed: Boolean(image.complete) };
	}

	/**
	 * Replace every `{ id, mimeType, staged: true }` of an answer by the staged image `{ id, mimeType, data }`. Returns an
	 * `incomplete` error that names the missing ids when one is not (or no longer) whole, and never changes its input.
	 */
	resolve(
		flowId: string,
		response: unknown
	): { error: Json } | { response: unknown } {
		if (!(isRecord(response) && isRecord(response.answers))) {
			return { response };
		}
		const missing: string[] = [];
		const fill = (value: unknown): unknown => {
			if (!Array.isArray(value)) {
				return value;
			}
			return value.map((item) => {
				if (!(isRecord(item) && item.staged === true)) {
					return item;
				}
				const id = typeof item.id === "string" ? item.id : "";
				const image = this.flows.get(flowId)?.get(id);
				if (
					!image?.complete ||
					(item.mimeType !== undefined && item.mimeType !== image.mimeType)
				) {
					missing.push(id);
					return item;
				}
				return { id, mimeType: image.mimeType, data: image.complete.data };
			});
		};
		const answers: Json = {};
		for (const [questionId, answer] of Object.entries(response.answers)) {
			if (!isRecord(answer)) {
				answers[questionId] = answer;
				continue;
			}
			const next: Json = { ...answer };
			if ("customImages" in answer) {
				next.customImages = fill(answer.customImages);
			}
			if ("noteImages" in answer) {
				next.noteImages = fill(answer.noteImages);
			}
			if (isRecord(answer.optionNoteImages)) {
				next.optionNoteImages = Object.fromEntries(
					Object.entries(answer.optionNoteImages).map(([value, list]) => [
						value,
						fill(list),
					])
				);
			}
			answers[questionId] = next;
		}
		if (missing.length > 0) {
			return error(
				"incomplete",
				"An image of this answer was not fully received",
				{
					imageIds: [...new Set(missing)].slice(0, 20),
				}
			);
		}
		return { response: { ...response, answers } };
	}

	private report(image: Staged): Json {
		return {
			received: image.complete ? image.count : image.chunks.size,
			count: image.count,
			complete: Boolean(image.complete),
			...(image.complete
				? { bytes: image.complete.bytes, sha256: image.complete.sha256 }
				: {}),
		};
	}

	private chars(images: Map<string, Staged>): number {
		let total = 0;
		for (const image of images.values()) {
			total += image.chars;
		}
		return total;
	}

	private discardIfEmpty(
		images: Map<string, Staged>,
		id: string,
		image: Staged
	): void {
		if (image.chunks.size === 0 && !image.complete) {
			images.delete(id);
		}
	}

	private assemble(
		image: Staged
	): { error: Json } | { complete: NonNullable<Staged["complete"]> } {
		const parts: string[] = [];
		for (let index = 0; index < image.count; index++) {
			const part = image.chunks.get(index);
			if (part === undefined) {
				return error("incomplete", "A chunk is missing");
			}
			parts.push(part);
		}
		return this.finish(parts.join(""), image.mimeType);
	}

	/** Check a whole base64 image and measure it. */
	private finish(
		data: string,
		mimeType: string
	): { error: Json } | { complete: NonNullable<Staged["complete"]> } {
		if (!BASE64_CHUNK.test(data) || data.length % 4 !== 0) {
			return error("bad-request", "The image is not valid base64");
		}
		const bytes = (data.length / 4) * 3 - paddingOf(data);
		if (bytes > ASK_IMAGE_LIMITS.imageBytes) {
			return error("too-large", "The image is too large");
		}
		const raw = Buffer.from(data, "base64");
		const size = imageSize(raw, mimeType);
		return {
			complete: {
				data,
				bytes,
				sha256: createHash("sha256").update(raw).digest("hex"),
				...(size ?? {}),
			},
		};
	}

	/**
	 * Stage a whole image the extension itself holds (the clipboard read on Pi's machine). The id is made here when none is
	 * given. Returns the image's info, or an error when it is invalid, too large or does not fit the flow's room.
	 */
	add(
		flowId: string,
		image: { data: string; id?: string; mimeType: string }
	): { error: Json } | { image: StagedImageInfo } {
		if (!MIME_TYPES.has(image.mimeType)) {
			return error("bad-request", "The image type is not supported");
		}
		const id = image.id ?? randomUUID();
		if (!ID_PATTERN.test(id)) {
			return error("bad-request", "imageId is not valid");
		}
		const done = this.finish(image.data, image.mimeType);
		if ("error" in done) {
			return done;
		}
		let images = this.flows.get(flowId);
		if (!images) {
			images = new Map();
			this.flows.set(flowId, images);
		}
		if (!images.has(id) && images.size >= ASK_IMAGE_LIMITS.imagesPerFlow) {
			return error("too-many", "Too many images are staged for this form");
		}
		if (this.chars(images) + image.data.length > ASK_IMAGE_LIMITS.flowChars) {
			return error(
				"too-large",
				"Too many image bytes are staged for this form"
			);
		}
		images.set(id, {
			mimeType: image.mimeType,
			count: 1,
			chunks: new Map(),
			chars: image.data.length,
			complete: done.complete,
		});
		return {
			image: {
				id,
				mimeType: image.mimeType,
				bytes: done.complete.bytes,
				sha256: done.complete.sha256,
				...(done.complete.width
					? { width: done.complete.width, height: done.complete.height }
					: {}),
			},
		};
	}
}

interface Chunk {
	count: number;
	data: string;
	id: string;
	index: number;
	mimeType: string;
}

function isChunkData(data: unknown): data is string {
	return (
		typeof data === "string" &&
		data.length > 0 &&
		data.length <= ASK_IMAGE_LIMITS.chunk &&
		data.length % 4 === 0 &&
		BASE64_CHUNK.test(data)
	);
}

/** One `image` request, checked: the id, the type, the position in the image and the base64 piece. */
function parseChunk(request: Json): Chunk | { error: Json } {
	const { imageId, mimeType, data, index, count } = request;
	if (typeof imageId !== "string" || !ID_PATTERN.test(imageId)) {
		return error("bad-request", "imageId is not valid");
	}
	if (typeof mimeType !== "string" || !MIME_TYPES.has(mimeType)) {
		return error("bad-request", "The image type is not supported");
	}
	if (
		!(
			typeof count === "number" &&
			typeof index === "number" &&
			Number.isInteger(count) &&
			Number.isInteger(index) &&
			count >= 1 &&
			count <= ASK_IMAGE_LIMITS.chunks &&
			index >= 0 &&
			index < count
		)
	) {
		return error("bad-request", "The chunk index or count is not valid");
	}
	if (!isChunkData(data)) {
		return error("bad-request", "The chunk is not valid base64");
	}
	// Only the last chunk may carry padding; every other one must be a full chunk's worth.
	if (
		index !== count - 1 &&
		(data.length !== ASK_IMAGE_LIMITS.chunk || data.includes("="))
	) {
		return error("bad-request", "Only the last chunk may be short");
	}
	return { id: imageId, mimeType, index, count, data };
}

function paddingOf(base64: string): number {
	if (base64.endsWith("==")) {
		return 2;
	}
	return base64.endsWith("=") ? 1 : 0;
}

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
