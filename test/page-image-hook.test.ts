/**
 * The page image hook as the runtime calls it: JMComic put through the core's own
 * `processPageImage`, with an image as its source serves it. The core holds a bridge to what it
 * declares (every rectangle of a layout inside its image), so this is where the bridge and the
 * contract are seen to agree.
 */
import { expect, test } from "bun:test";
import type { HostCapabilities } from "@comical/contract";
import { processPageImage } from "@comical/core";
import jmcomic from "../src/jmcomic.ts";

const caps: HostCapabilities = {
  network: { request: async (req) => ({ url: req.url, status: 404, statusText: "", headers: {}, body: "" }) },
  storage: { get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [], secure: { get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [] } },
  log: { debug() {}, info() {}, warn() {}, error() {} },
  settings: {},
};

/** A PNG's first bytes, enough for its size to be read. */
function png(width: number, height: number): Uint8Array {
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, ...be(width), ...be(height), 8, 6, 0, 0, 0]);
}

test("JMComic: a layout for the image as served, and the image untouched", async () => {
  const bridge = jmcomic(caps);
  expect(bridge.info.images?.process).toEqual({});
  const image = png(720, 1005);
  const out = await processPageImage({
    info: bridge.info,
    bridge,
    url: "https://cdn-msp.18comic.ink/media/photos/1490833/00001.webp",
    bytes: image,
    headers: {},
    context: { strips: "10" },
  });
  expect(out.bytes).toBe(image);
  expect(out.layout).toMatchObject({ width: 720, height: 1005 });
  // Ten strips of 100 rows, the last source strip five rows taller, drawn bottom-up.
  expect(out.layout!.ops).toHaveLength(10);
  expect(out.layout!.ops[0]).toEqual({ op: "copy", src: { x: 0, y: 900, w: 720, h: 105 }, dst: { x: 0, y: 0, w: 720, h: 105 } });
});

test("a page with no strip count is served as it came", async () => {
  const bridge = jmcomic(caps);
  const image = png(10, 10);
  expect(await processPageImage({ info: bridge.info, bridge, url: "https://x.test/1", bytes: image, headers: {}, context: {} })).toEqual({ bytes: image, format: "png" });
});
