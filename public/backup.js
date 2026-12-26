// Local copies and portable, self-contained ZIP downloads. No secrets or original
// upload bodies belong in the media database or in the project export.
(() => {
  "use strict";

  const MiB = 1024 * 1024;
  const MAX_FILE = 128 * MiB;
  const MAX_ARCHIVE = 512 * MiB;
  const EXT = new Map([
    ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
    ["video/mp4", "mp4"], ["video/webm", "webm"], ["video/quicktime", "mov"],
  ]);

  function allowed(url) {
    if (typeof url !== "string" || url.length > 2048) return false;
    try {
      const u = new URL(url);
      return u.protocol === "https:" && !u.username && !u.password && !u.port &&
        (u.hostname === "fal.media" || u.hostname.endsWith(".fal.media"));
    } catch {
      return false;
    }
  }

  // Do not hand an arbitrary server response (for example an HTML error page)
  // to an image/video element, a blob download, or the offline player.
  async function checkedMedia(blob, kind) {
    if (!(blob instanceof Blob) || !blob.size || blob.size > MAX_FILE) throw new Error("Invalid media file.");
    const bytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const starts = (...values) => values.every((b, i) => bytes[i] === b);
    const tag = (offset) => String.fromCharCode(...bytes.slice(offset, offset + 4));
    let type;
    if (starts(137, 80, 78, 71, 13, 10, 26, 10)) type = "image/png";
    else if (starts(255, 216, 255)) type = "image/jpeg";
    else if (tag(0) === "RIFF" && tag(8) === "WEBP") type = "image/webp";
    else if (starts(26, 69, 223, 163)) type = "video/webm";
    else if (tag(4) === "ftyp") type = tag(8) === "qt  " ? "video/quicktime" : "video/mp4";
    if (!type || type.split("/")[0] !== kind) throw new Error("Unrecognized " + kind + " file.");
    return blob.type === type ? blob : blob.slice(0, blob.size, type);
  }

  // Keep this database separate from the editor's metadata. A blocked or full
  // media store must not prevent tracking jobs or downloading a project.
  let connection;
  function openDatabase() {
    if (!connection) {
      connection = new Promise((resolve, reject) => {
        const request = indexedDB.open("cinefable-media", 1);
        let blocked = false;
        request.onblocked = () => {
          blocked = true;
          reject(new Error("Another tab is blocking local media storage."));
        };
        request.onupgradeneeded = () => request.result.createObjectStore("files");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (blocked) return db.close();
          db.onversionchange = () => { db.close(); connection = null; };
          db.onclose = () => { connection = null; };
          resolve(db);
        };
      }).catch((err) => { connection = null; throw err; });
    }
    return connection;
  }

  async function transaction(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("files", mode);
      const request = action(tx.objectStore("files"));
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error || new Error("Media storage request aborted."));
    });
  }

  async function cached(url, kind) {
    if (!allowed(url)) return null;
    try {
      const blob = await transaction("readonly", (store) => store.get(url));
      return blob ? await checkedMedia(blob, kind) : null;
    } catch {
      return null;
    }
  }

  const waiting = [];
  let active = 0;
  async function fetchMedia(url, kind) {
    if (active >= 3) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(url, {
        signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", cache: "no-store", mode: "cors",
      });
      // A partial response can have a valid file header but no playable tail.
      if (response.status !== 200 || !response.body) throw new Error("Media unavailable (HTTP " + response.status + ").");
      const oversized = () => new Error("Media exceeds the 128 MiB local copy limit.");
      if (Number(response.headers.get("Content-Length")) > MAX_FILE) throw oversized();
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_FILE) throw oversized();
        chunks.push(value);
      }
      return await checkedMedia(new Blob(chunks), kind);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      if (waiting.length) waiting.shift()();
      else active--;
    }
  }

  // Share in-flight reads between previews, backups and exports. A failed
  // storage write can be retried and never prevents a direct download.
  const loads = new Map();
  const saves = new Map();
  async function load(url, kind) {
    if (!allowed(url) || !["image", "video"].includes(kind)) throw new Error("Unsupported media source.");
    const key = kind + "|" + url;
    if (!loads.has(key)) {
      const task = cached(url, kind).then(async (blob) =>
        blob ? { blob, local: true } : { blob: await fetchMedia(url, kind), local: false });
      loads.set(key, task.finally(() => loads.delete(key)));
    }
    return loads.get(key);
  }

  async function read(url, kind) {
    return (await load(url, kind)).blob;
  }

  async function ensure(url, kind) {
    const key = kind + "|" + url;
    if (!saves.has(key)) {
      const state = { url, keep: true };
      state.promise = load(url, kind).then(async ({ blob, local }) => {
        if (!local && state.keep) {
          try {
            await transaction("readwrite", (store) => store.put(blob, url));
          } catch (err) {
            if (err?.name === "QuotaExceededError") throw new Error("Browser storage is full. Free space and retry.");
            throw new Error("Could not store a local copy. Check this site's storage permissions.");
          }
        }
        return blob;
      }).finally(() => saves.delete(key));
      saves.set(key, state);
    }
    const current = saves.get(key);
    current.keep = true;
    return current.promise;
  }

  async function prune(referencedUrls) {
    if (typeof referencedUrls === "string" || !referencedUrls?.[Symbol.iterator]) {
      throw new Error("Cannot prune media without the current project references.");
    }
    const keep = new Set(referencedUrls);
    for (const state of saves.values()) state.keep = keep.has(state.url);
    let deleted = 0;
    await transaction("readwrite", (store) => {
      const request = store.openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (!keep.has(cursor.key)) {
          store.delete(cursor.key);
          deleted++;
        }
        cursor.continue();
      };
    });
    return deleted;
  }

  function filename(item, mime) {
    if (!EXT.has(mime)) throw new Error("Unsupported download type.");
    const date = new Date(item.ts || Date.now());
    const stamp = (Number.isFinite(date.getTime()) ? date : new Date()).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    return "cinefable-" + (item.kind === "video" ? "video" : "image") + "-" + stamp + "." + EXT.get(mime);
  }

  function download(blob, name) {
    if (!/^[a-zA-Z0-9_-]+\.[a-z0-9]+$/.test(name) ||
        name.split(".").pop() !== (blob.type === "application/zip" ? "zip" : EXT.get(blob.type))) {
      throw new Error("Unsupported download name or file type.");
    }
    const link = document.createElement("a");
    const href = URL.createObjectURL(blob);
    try {
      link.href = href;
      link.download = name;
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    }
  }

  // ZIP32 store mode. Encoded media is already compressed. Hash each file in
  // chunks and give Blob the originals rather than building a second big buffer.
  const crcTable = Uint32Array.from({ length: 256 }, (_, c) => {
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    return c;
  });
  async function crc32(blob) {
    let crc = 0xffffffff;
    for (let offset = 0; offset < blob.size; offset += MiB) {
      const bytes = new Uint8Array(await blob.slice(offset, offset + MiB).arrayBuffer());
      for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  class Zip {
    parts = [];
    directory = [];
    bytes = 0;
    directorySize = 0;

    async add(path, blob) {
      const name = new TextEncoder().encode(path);
      if (this.bytes + this.directorySize + blob.size + 98 + name.length * 2 > MAX_ARCHIVE ||
          this.directory.length >= 65534) throw new Error("Archive too large. Export fewer items.");
      const local = new DataView(new ArrayBuffer(30 + name.length));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(12, 33, true); // DOS date 1980-01-01
      local.setUint32(14, await crc32(blob), true);
      local.setUint32(18, blob.size, true);
      local.setUint32(22, blob.size, true);
      local.setUint16(26, name.length, true);
      new Uint8Array(local.buffer, 30).set(name);
      const central = new DataView(new ArrayBuffer(46 + name.length));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      new Uint8Array(central.buffer, 6).set(new Uint8Array(local.buffer, 4, 26));
      central.setUint32(42, this.bytes, true);
      new Uint8Array(central.buffer, 46).set(name);
      this.parts.push(local, blob);
      this.bytes += local.byteLength + blob.size;
      this.directory.push(central);
      this.directorySize += central.byteLength;
    }

    finish() {
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, this.directory.length, true);
      end.setUint16(10, this.directory.length, true);
      end.setUint32(12, this.directorySize, true);
      end.setUint32(16, this.bytes, true);
      return new Blob([...this.parts, ...this.directory, end], { type: "application/zip" });
    }
  }

  // This function runs inside the extracted story.html. It only sees generated
  // relative paths, never prompts, original URLs or any of the editor's state.
  function offlinePlayback() {
    const shots = document.querySelectorAll("li");
    const toggle = document.querySelector("#toggle");
    const stage = document.querySelector("main");
    const counter = document.querySelector("output");
    let index = 0, paused = true, ended = false, timer, left, started, media;
    function label() {
      toggle.textContent = ended ? "Replay" : paused ? "Play" : "Pause";
    }
    function advance() {
      if (paused) return;
      if (index + 1 < shots.length) show(index + 1);
      else {
        ended = paused = true;
        label();
      }
    }
    function play() {
      clearTimeout(timer);
      timer = null;
      if (media instanceof HTMLVideoElement) {
        const video = media;
        if (paused) video.pause();
        else video.play().catch((error) => {
          if (video !== media || paused || error.name === "AbortError") return;
          if (error.name === "NotAllowedError") {
            paused = true;
            label();
          } else show(index, true);
        });
      } else if (!paused && (!(media instanceof HTMLImageElement) || media.naturalWidth)) {
        started = performance.now();
        timer = setTimeout(advance, left);
      }
      label();
    }
    function show(i, fallback = false) {
      clearTimeout(timer);
      timer = null;
      if (media instanceof HTMLVideoElement) media.pause();
      index = i;
      ended = false;
      left = 3000;
      const shot = shots[i].dataset;
      counter.textContent = "Shot " + (i + 1) + " of " + shots.length;
      if (shot.video && !fallback) {
        const video = document.createElement("video");
        media = video;
        video.playsInline = true;
        video.onended = () => { if (video === media) advance(); };
        video.onerror = () => { if (video === media) show(i, true); };
        video.src = shot.video;
      } else if (shot.image) {
        const img = document.createElement("img");
        media = img;
        img.alt = "Shot " + (i + 1);
        img.onload = () => { if (img === media && !timer) play(); };
        img.onerror = () => {
          if (img !== media) return;
          media = document.createElement("p");
          media.textContent = "This shot's image is missing or cannot be displayed.";
          stage.replaceChildren(media);
          play();
        };
        img.src = shot.image;
      } else {
        media = document.createElement("p");
        media.textContent = "This shot's media was unavailable during export.";
      }
      stage.replaceChildren(media);
      play();
    }
    toggle.onclick = () => {
      if (ended) { paused = false; return show(0); }
      if (!paused && timer) left = Math.max(0, left - (performance.now() - started));
      paused = !paused;
      play();
    };
    document.querySelector("#prev").onclick = () => show(Math.max(index - 1, 0));
    document.querySelector("#next").onclick = () => show(Math.min(index + 1, shots.length - 1));
    show(0);
  }

  function storyPage(shots) {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
    const rows = shots.map((s) => '<li data-image="' + (s.image?.path || "") +
      '" data-video="' + (s.video?.path || "") + '"></li>').join("");
    return new Blob([
      '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'; ',
      "img-src 'self' file:; media-src 'self' file:; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'\">",
      '<title>CineFable story</title><style nonce="' + nonce + '">',
      'body{margin:0;background:#121212;color:white;font:16px system-ui;text-align:center}main{display:grid;place-items:center;height:78vh}',
      'video,img{max-width:100%;max-height:78vh}output{display:block;margin:1em}button{padding:.75em;margin:.25em;border:0;border-radius:.5em}',
      '#toggle{background:#fac921;min-width:7em}</style><body><main></main><output></output>',
      '<button id="prev">Previous</button><button id="toggle">Play</button><button id="next">Next</button>',
      '<ol hidden>', rows, '</ol><script nonce="', nonce, '">(', offlinePlayback.toString(), ')();</script></body></html>',
    ]);
  }

  // Only the generated local filename (or null for unavailable media) can
  // enter project.json. In particular, signed URL query strings stay private.
  class Asset {
    constructor(url, kind, number, project) {
      this.url = url;
      this.kind = kind;
      this.base = (project ? "media/" : "") + String(number).padStart(4, "0") + "-" + kind;
      this.path = this.base + ".webp"; // longest extension for the size estimate
    }
    toJSON() { return this.path; }
  }

  function settings(raw, asset) {
    const params = {};
    if (!raw || typeof raw !== "object") return params;
    for (const name of ["num_images", "duration", "seed", "refsOmitted"]) {
      if (Number.isSafeInteger(raw[name]) && raw[name] >= 0) params[name] = raw[name];
    }
    if (typeof raw.aspect_ratio === "string" && /^(auto|\d{1,2}:\d{1,2})$/.test(raw.aspect_ratio)) {
      params.aspect_ratio = raw.aspect_ratio;
    }
    if (["1K", "2K", "4K", "720p", "1080p"].includes(raw.resolution)) params.resolution = raw.resolution;
    if (["png", "jpeg", "webp"].includes(raw.output_format)) params.output_format = raw.output_format;
    if (Array.isArray(raw.refs)) params.refs = raw.refs.slice(0, 14).map((url) => asset(url, "image"));
    return params;
  }

  async function archive({ gallery = [], story = [], project = false, onProgress } = {}) {
    const assets = new Map();
    function asset(url, kind) {
      if (typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
      const key = kind + "|" + url;
      if (!assets.has(key)) assets.set(key, new Asset(url, kind, assets.size + 1, project));
      return assets.get(key);
    }
    const prompt = (item) => typeof item.prompt === "string" ? item.prompt.slice(0, 50_000) : "";
    // Snapshot and prioritize story shots so a crowded gallery does not
    // consume the archive budget first. Copy only explicit, non-secret fields.
    const shots = project ? story.map((shot) => ({
      image: asset(shot.url, "image"), video: asset(shot.videoUrl, "video"), prompt: prompt(shot),
    })) : [];
    const cards = [];
    for (const item of gallery) {
      if (item.status !== "done" || !["image", "video"].includes(item.kind)) continue;
      const file = asset(item.url, item.kind);
      if (project) cards.push({
        kind: item.kind, file, prompt: prompt(item), ts: Number.isSafeInteger(item.ts) ? item.ts : null,
        source: asset(item.sourceUrl, "image"), params: settings(item.params, asset),
      });
    }
    const zip = new Zip();
    const total = assets.size;
    const exportedAt = new Date().toISOString();
    const manifest = (missing) => new Blob([JSON.stringify({
      format: "cinefable-project", version: 1, exportedAt, missing, story: shots, gallery: cards,
    }, null, 2)]);
    // Leave space for all metadata, even when some large videos cannot fit.
    const metadata = project ? manifest(total).size + (shots.length ? storyPage(shots).size : 0) + 256 : 0;
    let room = MAX_ARCHIVE - metadata - 22;
    let done = 0, included = 0, limited = false;
    for (const file of assets.values()) {
      file.path = null;
      if (room > 160 && included < 65532) {
        let blob;
        try {
          blob = await read(file.url, file.kind);
        } catch {
          // An expired file should not block the rest of the export.
        }
        if (blob && blob.size + 160 <= room) {
          file.path = file.base + "." + EXT.get(blob.type);
          await zip.add(file.path, blob);
          room -= blob.size + 160;
          included++;
        } else if (blob) limited = true;
      } else limited = true;
      done++;
      onProgress?.(done, total);
    }
    const missing = total - included;
    if (project) {
      await zip.add("project.json", manifest(missing));
      if (shots.length) await zip.add("story.html", storyPage(shots));
    } else if (!included) {
      throw new Error("No media could be downloaded. Check your connection and try again.");
    }
    return { blob: zip.finish(), included, missing, total, limited };
  }

  const api = Object.freeze({ cached, ensure, read, prune, archive, filename, download });
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else window.CineBackup = api;
})();
