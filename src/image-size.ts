/**
 * The pixel size of a PNG, GIF, WebP or JPEG, read from its header. The GUI draws a preview at its true proportions
 * without decoding the image. Returns undefined for bytes that are not that format; the size is only a hint, never a check.
 */
export function imageSize(
	bytes: Uint8Array,
	mimeType: string
): { height: number; width: number } | undefined {
	switch (mimeType) {
		case "image/png":
			return png(bytes);
		case "image/gif":
			return gif(bytes);
		case "image/webp":
			return webp(bytes);
		case "image/jpeg":
			return jpeg(bytes);
		default:
			return;
	}
}

const BYTE = 256;
const MAX_SIDE = 1_000_000;
const WEBP_LOSSLESS_SIDE = 16_384;

const at = (b: Uint8Array, index: number) => b[index] ?? 0;
const u16be = (b: Uint8Array, index: number) =>
	at(b, index) * BYTE + at(b, index + 1);
const u16le = (b: Uint8Array, index: number) =>
	at(b, index) + at(b, index + 1) * BYTE;
const u24le = (b: Uint8Array, index: number) =>
	u16le(b, index) + at(b, index + 2) * BYTE * BYTE;
const u32be = (b: Uint8Array, index: number) =>
	u16be(b, index) * BYTE * BYTE + u16be(b, index + 2);
const ascii = (b: Uint8Array, index: number, length: number) =>
	String.fromCharCode(...b.slice(index, index + length));

function sized(width: number, height: number) {
	return width > 0 && height > 0 && width < MAX_SIDE && height < MAX_SIDE
		? { width, height }
		: undefined;
}

function png(b: Uint8Array) {
	return ascii(b, 1, 3) === "PNG" && ascii(b, 12, 4) === "IHDR"
		? sized(u32be(b, 16), u32be(b, 20))
		: undefined;
}

function gif(b: Uint8Array) {
	return ascii(b, 0, 3) === "GIF" ? sized(u16le(b, 6), u16le(b, 8)) : undefined;
}

function webp(b: Uint8Array) {
	if (ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") {
		return;
	}
	const kind = ascii(b, 12, 4);
	if (kind === "VP8X") {
		return sized(u24le(b, 24) + 1, u24le(b, 27) + 1);
	}
	if (kind === "VP8L") {
		// 14 + 14 bits, little-endian, after the signature byte: the width, then the height.
		const word = u16le(b, 21) + u16le(b, 23) * BYTE * BYTE;
		return sized(
			(word % WEBP_LOSSLESS_SIDE) + 1,
			(Math.floor(word / WEBP_LOSSLESS_SIDE) % WEBP_LOSSLESS_SIDE) + 1
		);
	}
	if (kind === "VP8 ") {
		return sized(
			u16le(b, 26) % WEBP_LOSSLESS_SIDE,
			u16le(b, 28) % WEBP_LOSSLESS_SIDE
		);
	}
	return;
}

const NOT_FRAME = new Set([0xc4, 0xc8, 0xcc]);

function jpeg(b: Uint8Array) {
	if (at(b, 0) !== 0xff || at(b, 1) !== 0xd8) {
		return;
	}
	let index = 2;
	while (index + 9 < b.length) {
		const marker = at(b, index + 1);
		if (at(b, index) !== 0xff || marker === 0xff) {
			index++;
			continue;
		}
		// Start-of-frame markers carry the size; DHT, JPG and DAC share their range and do not.
		if (marker >= 0xc0 && marker <= 0xcf && !NOT_FRAME.has(marker)) {
			return sized(u16be(b, index + 7), u16be(b, index + 5));
		}
		index += 2 + (marker >= 0xd0 && marker <= 0xd9 ? 0 : u16be(b, index + 2));
	}
	return;
}
