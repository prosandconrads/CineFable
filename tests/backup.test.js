"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const backup = require("../public/backup.js");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAFkB9FAAAAAASUVORK5CYII=", "base64");
const url = "https://v3.fal.media/files/a.png?token=private";
const image = { id: "example-1", kind: "image", url, status: "done", ts: 1000 };

// Verify both ZIP directories and each member's CRC, including on Node 20
// where node:zlib does not yet provide crc32.
async function members(blob) {
  assert.equal(blob.type, "application/zip");
  const bytes = Buffer.from(await blob.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  let index = bytes.readUInt32LE(end + 16);
  assert.equal(index + bytes.readUInt32LE(end + 12), end);
  const entries = new Map();
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    assert.equal(bytes.readUInt32LE(index), 0x02014b50);
    const size = bytes.readUInt32LE(index + 24);
    const length = bytes.readUInt16LE(index + 28);
    const path = bytes.toString("utf8", index + 46, index + 46 + length);
    const offset = bytes.readUInt32LE(index + 42);
    assert.equal(bytes.readUInt32LE(offset), 0x04034b50);
    assert.equal(bytes.toString("utf8", offset + 30, offset + 30 + length), path);
    assert.equal(bytes.readUInt32LE(offset + 18), size);
    const content = bytes.subarray(offset + 30 + length, offset + 30 + length + size);
    let checksum = -1;
    for (const byte of content) {
      checksum ^= byte;
      for (let j = 0; j < 8; j++) checksum = (checksum >>> 1) ^ (checksum & 1 ? 0xedb88320 : 0);
    }
    assert.equal(~checksum >>> 0, bytes.readUInt32LE(index + 16));
    assert.equal(~checksum >>> 0, bytes.readUInt32LE(offset + 14));
    entries.set(path, content);
    index += 46 + length;
  }
  assert.equal(index, end);
  return entries;
}

test("media requests are limited to the HTTPS fal CDN, omit credentials and reject redirects", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(PNG));
  for (const address of ["http://fal.media/b", "https://fal.media.evil.test/b", "https://unknown.test/b",
    "https://fal.media:8443/b", "https://user:pass@fal.media/b", "data:image/png;base64,aGVsbG8="]) {
    await assert.rejects(backup.read(address, "image"), /Unsupported media source/);
  }
  assert.equal(fetch.mock.callCount(), 0);
  const [a, b] = await Promise.all([backup.read(url, "image"), backup.read(url, "image")]);
  assert.equal(a, b);
  assert.equal(a.type, "image/png");
  assert.equal(fetch.mock.callCount(), 1);
  const [address, options] = fetch.mock.calls[0].arguments;
  assert.equal(address, url);
  assert.equal(options.credentials, "omit");
  assert.equal(options.referrerPolicy, "no-referrer");
  assert.equal(options.redirect, "error");
  assert.equal(backup.filename(image, a.type), "cinefable-image-19700101-000001.png");
});

test("oversized responses, HTML and unexpected media types are rejected and retryable", async (t) => {
  const replies = [
    new Response(PNG, { headers: { "Content-Length": String(129 * 1024 * 1024) } }),
    new Response(PNG.subarray(0, 16), { status: 206 }),
    new Response("<html>Error</html>", { headers: { "Content-Type": "image/png" } }),
    new Response(PNG), new Response(PNG),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  await assert.rejects(backup.read(url, "image"), /limit/);
  await assert.rejects(backup.read(url, "image"), /206/);
  await assert.rejects(backup.read(url, "image"), /Unrecognized/);
  await assert.rejects(backup.read(url, "video"), /Unrecognized/);
  assert.equal((await backup.read(url, "image")).size, PNG.length);
});

test("Save all makes a single ZIP with available files and reports missing media", async (t) => {
  t.mock.method(globalThis, "fetch", async (address) => address === url ? new Response(PNG) : new Response("", { status: 404 }));
  const gone = { ...image, url: "https://fal.media/gone.png" };
  const progress = [];
  const result = await backup.archive({
    gallery: [image, image, { ...gone, status: "pending" }, gone],
    onProgress: (...args) => progress.push(args),
  });
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.equal(result.included, 1);
  assert.equal(result.missing, 1);
  const files = await members(result.blob);
  assert.deepEqual([...files.keys()], ["0001-image.png"]);
  assert.deepEqual(files.get("0001-image.png"), PNG);
  await assert.rejects(backup.archive({ gallery: [gone] }), /No media/);
});

test("project ZIP references local files only and keeps prompts out of executable content", async (t) => {
  const second = "https://fal.media/files/b.png";
  const missing = "https://fal.media/files/lost.webm";
  const upload = "data:image/png;base64,aGVsbG8=";
  const prompt = "</script><img onerror=bad()>";
  t.mock.method(globalThis, "fetch", async (address) =>
    address === missing ? new Response("", { status: 404 }) : new Response(PNG));
  const result = await backup.archive({
    project: true,
    gallery: [{ ...image, sourceUrl: upload, key: "secret-key", params: { seed: 12, refs: [second, upload], key: "hidden-key" } }],
    story: [{ url, videoUrl: missing, prompt }, { url: second, prompt: "Two" }],
  });
  const files = await members(result.blob);
  assert.equal(result.included, 2);
  assert.equal(result.missing, 1);
  const manifest = files.get("project.json").toString("utf8");
  const player = files.get("story.html").toString("utf8");
  const data = JSON.parse(manifest);
  assert.equal(data.version, 1);
  assert.equal(data.missing, 1);
  assert.equal(data.story[0].prompt, prompt);
  assert.equal(data.story[0].video, null);
  assert.equal(data.gallery[0].params.seed, 12);
  assert.equal(data.gallery[0].file, data.story[0].image);
  assert.equal(data.gallery[0].params.refs[0], data.story[1].image);
  assert.deepEqual(files.get(data.story[0].image), PNG);
  assert.ok(player.includes(data.story[0].image));
  assert.match(player, /Content-Security-Policy/);
  assert.ok(!player.includes(prompt));
  assert.doesNotMatch(manifest + player, /secret-key|hidden-key|data:image|https:\/\/|token=private/);
});

test("the project manifest is recoverable even with all media unavailable", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const result = await backup.archive({ project: true, gallery: [image] });
  assert.equal(result.missing, 1);
  const files = await members(result.blob);
  assert.equal(JSON.parse(files.get("project.json")).gallery[0].file, null);
});
