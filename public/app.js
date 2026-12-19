/* CineFable frontend — two modes (Nano Banana Pro images, Happy Horse video),
   a gallery, and a story panel that plays shots back in order.

   Everything on the page is built with DOM APIs, never HTML strings, and every
   URL that came from storage, a drag, or the network is checked before use. */
"use strict";

const $ = (id) => document.getElementById(id);

const ENDPOINTS = {
  imageText: "fal-ai/nano-banana-pro",
  imageEdit: "fal-ai/nano-banana-pro/edit",
  video: "alibaba/happy-horse/image-to-video",
};
const KNOWN_ENDPOINTS = new Set(Object.values(ENDPOINTS));

const STORE = {
  gallery: "cinefable-gallery",
  view: "cinefable-gallery-view",
  story: "cinefable-story",
  key: "cinefable-fal-key",
};

const GALLERY_LIMIT = 200;
const MAX_REFS = 14;
const MAX_SEED = 2147483647;
const MAX_POLL_FAILURES = 6;
const STILL_SHOT_MS = 3000; // how long the player holds a shot that has no video
const POLL = {
  image: { intervalMs: 2500, timeoutMs: 10 * 60 * 1000 },
  video: { intervalMs: 5000, timeoutMs: 30 * 60 * 1000 },
};
// Uploads travel as base64 inside the request, so large files are shrunk first.
const UPLOAD = {
  passthroughTypes: new Set(["image/png", "image/jpeg", "image/webp"]),
  passthroughBytes: 1_000_000,
  targetBytes: 1_200_000,
  maxEdge: 2048,
};

// ---------- small helpers ----------

// Creates an element. Strings only ever become text or attribute values.
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") node.className = value;
    else if (name === "text") node.textContent = value;
    else if (name === "on") for (const [type, fn] of Object.entries(value)) node.addEventListener(type, fn);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.filter(Boolean));
  return node;
}

function iconButton(icon, label, onClick, className) {
  return h("button", { type: "button", class: className, text: icon, title: label, "aria-label": label, on: { click: onClick } });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRemoteUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isImageDataUri(value) {
  return typeof value === "string" && /^data:image\/(?:png|jpeg|webp|bmp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

const isImageRef = (value) => isRemoteUrl(value) || isImageDataUri(value);

function cleanText(value, max = 50_000) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function cleanSize(value) {
  return Number.isInteger(value) && value > 0 && value < 100_000 ? value : null;
}

function cleanId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
}

function readStore(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

let toastTimer = null;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 7000);
}

function formError(kind, message) {
  const el = $(`${kind}-error`);
  el.textContent = message || "";
  el.hidden = !message;
  if (message) el.scrollIntoView({ block: "nearest" });
}

function setSelect(id, value) {
  const select = $(id);
  const wanted = String(value);
  if ([...select.options].some((o) => o.value === wanted)) select.value = wanted;
}

// ---------- state ----------

let refImages = []; // data URIs or https URLs for nano banana edit mode
let videoSource = null; // data URI or https URL for the happy horse first frame
let videoShotId = null; // story shot the next video should be attached to
let gallery = readArray(STORE.gallery).map(cleanGalleryItem).filter(Boolean);
let story = readArray(STORE.story).map(cleanShot).filter(Boolean);
let galleryView = readView();

// What the server told us about reaching fal (see /api/config).
const server = { serverKey: "none", authed: false, maxBodyBytes: 4_200_000 };

function readArray(key) {
  const value = readStore(key, []);
  return Array.isArray(value) ? value : [];
}

// Stored as a bare word by earlier versions and as JSON now; accept both.
function readView() {
  try {
    return /video/.test(localStorage.getItem(STORE.view) || "") ? "video" : "image";
  } catch {
    return "image";
  }
}

// Saved data is treated as untrusted: only known fields with expected types survive.
function cleanParams(raw) {
  const params = {};
  if (!raw || typeof raw !== "object") return params;
  for (const name of ["aspect_ratio", "resolution", "output_format"]) {
    if (typeof raw[name] === "string") params[name] = raw[name].slice(0, 20);
  }
  for (const name of ["num_images", "duration", "seed", "refsOmitted"]) {
    if (Number.isInteger(raw[name]) && raw[name] >= 0) params[name] = raw[name];
  }
  if (Array.isArray(raw.refs)) params.refs = raw.refs.filter(isRemoteUrl).slice(0, MAX_REFS);
  return params;
}

function cleanGalleryItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.kind !== "image" && raw.kind !== "video") return null;
  const base = {
    id: cleanId(raw.id) || crypto.randomUUID(),
    kind: raw.kind,
    prompt: cleanText(raw.prompt),
    ts: Number.isFinite(raw.ts) ? raw.ts : 0,
    params: cleanParams(raw.params),
    sourceUrl: isRemoteUrl(raw.sourceUrl) ? raw.sourceUrl : null,
  };
  if (isRemoteUrl(raw.url)) {
    return { ...base, status: "done", url: raw.url, width: cleanSize(raw.width), height: cleanSize(raw.height) };
  }
  // A job that was still running when the page closed: pick it back up.
  const requestId = cleanId(raw.requestId);
  if (raw.status === "pending" && requestId && KNOWN_ENDPOINTS.has(raw.endpoint)) {
    return {
      ...base,
      status: "pending",
      requestId,
      endpoint: raw.endpoint,
      aspect: /^\d{1,4} \/ \d{1,4}$/.test(raw.aspect) ? raw.aspect : "16 / 9",
      shotId: cleanId(raw.shotId),
      message: "Reconnecting…",
    };
  }
  return null;
}

function cleanShot(raw) {
  if (!raw || typeof raw !== "object" || !isRemoteUrl(raw.url)) return null;
  return {
    id: cleanId(raw.id) || crypto.randomUUID(),
    url: raw.url,
    prompt: cleanText(raw.prompt),
    videoUrl: isRemoteUrl(raw.videoUrl) ? raw.videoUrl : null,
  };
}

function saveGallery() {
  const rows = [];
  for (const g of gallery) {
    const shared = { id: g.id, kind: g.kind, prompt: g.prompt, ts: g.ts, params: g.params, sourceUrl: g.sourceUrl };
    if (g.status === "done") {
      rows.push({ ...shared, status: "done", url: g.url, width: g.width, height: g.height });
    } else if ((g.status === "pending" || g.status === "stalled") && g.requestId) {
      // Kept so a reload can resume the job instead of losing a paid result.
      rows.push({ ...shared, status: "pending", requestId: g.requestId, endpoint: g.endpoint, aspect: g.aspect, shotId: g.shotId });
    }
  }
  if (!writeStore(STORE.gallery, rows.slice(0, GALLERY_LIMIT))) {
    toast("Couldn't save the gallery — this browser's storage is full or unavailable.");
  }
}

function saveStory() {
  writeStore(STORE.story, story);
}

// ---------- API key & access ----------

const KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;

function storedKey() {
  try {
    return sessionStorage.getItem(STORE.key) || localStorage.getItem(STORE.key) || "";
  } catch {
    return "";
  }
}

function keyIsRemembered() {
  try {
    return !!localStorage.getItem(STORE.key);
  } catch {
    return false;
  }
}

function storeKey(key, remember) {
  try {
    sessionStorage.removeItem(STORE.key);
    localStorage.removeItem(STORE.key);
    if (key) (remember ? localStorage : sessionStorage).setItem(STORE.key, key);
    return true;
  } catch {
    return false;
  }
}

function canGenerate() {
  return !!storedKey() || server.serverKey === "open" || (server.serverKey === "password" && server.authed);
}

function updateKeyUi(note) {
  const key = storedKey();
  const usingPassword = server.serverKey === "password";
  $("server-access").hidden = !usingPassword;
  $("unlock-form").hidden = server.authed;
  $("lock-btn").hidden = !server.authed;
  $("forget-key").hidden = !key;
  if (key) $("remember-key").checked = keyIsRemembered();

  let status;
  if (key) {
    const where = keyIsRemembered() ? "saved on this device" : "kept until this tab is closed";
    status = `Using your key ending in ${key.slice(-4)} (${where}).`;
  } else if (server.serverKey === "open") {
    status = "The server has a fal.ai key configured — no key needed here.";
  } else if (usingPassword) {
    status = server.authed
      ? "Unlocked — using the server's shared key."
      : "Enter the access password to use the shared key, or add your own fal.ai key.";
  } else if (server.serverKey === "locked") {
    status = "The server's shared key is switched off until its owner sets an access password. Add your own fal.ai key.";
  } else {
    status = "No key found. Paste your fal.ai key above.";
  }
  $("key-status").textContent = note || status;
}

function openKeySettings() {
  $("key-settings").open = true;
  $("key-settings").scrollIntoView({ block: "nearest" });
}

async function initConfig() {
  try {
    const cfg = await api("/api/config", { method: "GET", withKey: false });
    if (["none", "open", "password", "locked"].includes(cfg.serverKey)) server.serverKey = cfg.serverKey;
    server.authed = cfg.authed === true;
    if (Number.isInteger(cfg.maxBodyBytes) && cfg.maxBodyBytes > 0) server.maxBodyBytes = cfg.maxBodyBytes;
  } catch {}
  updateKeyUi();
  if (!canGenerate()) $("key-settings").open = true;
}

$("key-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const key = $("fal-key").value.trim();
  if (!key) return updateKeyUi("Paste a key first.");
  if (!KEY_PATTERN.test(key)) return updateKeyUi("That doesn't look like a fal.ai key (no spaces or line breaks).");
  if (!storeKey(key, $("remember-key").checked)) return updateKeyUi("This browser wouldn't store the key.");
  $("fal-key").value = "";
  updateKeyUi();
  resumeStalledJobs();
});

$("remember-key").addEventListener("change", (e) => {
  const key = storedKey();
  if (key) storeKey(key, e.target.checked);
  updateKeyUi();
});

$("forget-key").addEventListener("click", () => {
  storeKey(null);
  $("remember-key").checked = false;
  updateKeyUi();
});

$("unlock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = $("app-password").value;
  if (!password) return updateKeyUi("Enter the access password.");
  try {
    await api("/api/session", { body: { password }, withKey: false });
    server.authed = true;
    $("app-password").value = "";
    updateKeyUi();
    resumeStalledJobs();
  } catch (err) {
    updateKeyUi(err.message);
  }
});

$("lock-btn").addEventListener("click", async () => {
  try {
    await api("/api/session", { method: "DELETE", withKey: false });
    server.authed = false;
    updateKeyUi();
  } catch (err) {
    updateKeyUi(err.message);
  }
});

// ---------- talking to our server ----------

class ApiError extends Error {
  constructor(message, { status = 0, code = null, retryable = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

// Used when the server (or a proxy in front of it) answers without our JSON error body.
const HTTP_MESSAGES = {
  401: "Add your fal.ai API key in the settings below.",
  403: "The server refused this request.",
  404: "The server doesn't have this API route — it may be mid-deploy.",
  413: "That upload is too large for the server. Use fewer or smaller images.",
  429: "Too many requests. Wait a moment and try again.",
};

async function api(path, { method = "POST", body, withKey = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const key = withKey ? storedKey() : "";
  if (key) headers["x-fal-key"] = key;

  let resp;
  try {
    resp = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
  } catch {
    throw new ApiError("Couldn't reach the server. Check your connection.", { retryable: true });
  }

  // Read as text first: error pages from a host or proxy are often not JSON.
  let data = null;
  try {
    data = JSON.parse(await resp.text());
  } catch {}

  if (!resp.ok) {
    const message =
      (data && typeof data.error === "string" && data.error) ||
      HTTP_MESSAGES[resp.status] ||
      (resp.status >= 500 ? "The server had a problem. Try again shortly." : `Request failed (HTTP ${resp.status}).`);
    throw new ApiError(message, {
      status: resp.status,
      code: data && typeof data.code === "string" ? data.code : null,
      retryable: resp.status === 429 || resp.status >= 500,
    });
  }
  if (!data || typeof data !== "object") {
    throw new ApiError("The server sent an unexpected response.", { status: resp.status, retryable: true });
  }
  return data;
}

function needsCredentials(err) {
  return err.status === 401 && ["password_required", "key_required", "key_rejected"].includes(err.code);
}

// ---------- mode tabs ----------

function setMode(mode) {
  document.querySelectorAll(".mode-tab").forEach((tab) => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  $("form-image").hidden = mode !== "image";
  $("form-video").hidden = mode !== "video";
}
document.querySelectorAll(".mode-tab").forEach((tab) => tab.addEventListener("click", () => setMode(tab.dataset.mode)));

// Ctrl/Cmd+Enter in a prompt box submits its form.
for (const id of ["img-prompt", "vid-prompt"]) {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
  });
}

// ---------- uploads ----------

function readAsDataUri(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Couldn't read that file."));
    reader.readAsDataURL(blob);
  });
}

function drawToJpeg(bitmap, scale, quality) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; // JPEG has no transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Couldn't process that image."))), "image/jpeg", quality);
  });
}

// Returns a data URI small enough to send. Small PNG/JPEG/WebP files go through
// untouched; anything else is scaled to fit UPLOAD.maxEdge and saved as JPEG.
async function prepareUpload(file) {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
    throw new Error(`${file.name}: not a supported image type.`);
  }
  if (UPLOAD.passthroughTypes.has(file.type) && file.size <= UPLOAD.passthroughBytes) {
    return readAsDataUri(file);
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name}: this browser couldn't read that image.`);
  }
  try {
    let scale = Math.min(1, UPLOAD.maxEdge / Math.max(bitmap.width, bitmap.height));
    let quality = 0.9;
    for (let attempt = 0; ; attempt++) {
      const blob = await drawToJpeg(bitmap, scale, quality);
      if (blob.size <= UPLOAD.targetBytes || attempt === 4) return readAsDataUri(blob);
      quality -= 0.1;
      scale *= 0.85;
    }
  } finally {
    bitmap.close();
  }
}

// ---------- reference images (image mode) ----------

function addRef(uri) {
  if (!isImageRef(uri)) return false;
  if (refImages.length >= MAX_REFS) {
    formError("img", `You can add up to ${MAX_REFS} reference images.`);
    return false;
  }
  refImages.push(uri);
  renderRefs();
  return true;
}

function renderRefs() {
  $("img-refs").replaceChildren(
    ...refImages.map((uri, i) =>
      h(
        "div",
        { class: "ref-thumb" },
        h("img", { src: uri, alt: `Reference ${i + 1}` }),
        iconButton("×", `Remove reference ${i + 1}`, () => {
          refImages.splice(i, 1);
          renderRefs();
        })
      )
    )
  );
}

$("img-ref-pick").addEventListener("click", () => $("img-ref-input").click());
$("img-ref-input").addEventListener("change", async (e) => {
  formError("img", "");
  const files = [...e.target.files];
  e.target.value = "";
  for (const file of files) {
    try {
      if (!addRef(await prepareUpload(file))) break;
    } catch (err) {
      formError("img", err.message);
    }
  }
});

// ---------- video source image ----------

function setVideoSource(uri, shotId = null) {
  videoSource = uri && isImageRef(uri) ? uri : null;
  videoShotId = videoSource ? shotId : null;
  $("vid-source-pick").hidden = !!videoSource;
  $("vid-source-filled").hidden = !videoSource;
  if (videoSource) $("vid-source-img").src = videoSource;
  else $("vid-source-img").removeAttribute("src");
  updateShotNote();
}

// Tells the user when the next video will land on a story shot.
function updateShotNote() {
  const index = videoShotId ? story.findIndex((s) => s.id === videoShotId) : -1;
  if (index === -1) videoShotId = null;
  $("vid-shot-note").hidden = index === -1;
  $("vid-shot-note").textContent = index === -1 ? "" : `The video will be attached to story shot ${index + 1}.`;
}

$("vid-source-pick").addEventListener("click", () => $("vid-source-input").click());
$("vid-source-remove").addEventListener("click", () => setVideoSource(null));
$("vid-source-input").addEventListener("change", async (e) => {
  formError("vid", "");
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    setVideoSource(await prepareUpload(file));
  } catch (err) {
    formError("vid", err.message);
  }
});

// ---------- duration options (Happy Horse: 3–15s) ----------
for (let s = 3; s <= 15; s++) {
  $("vid-duration").append(h("option", { value: String(s), text: `${s}s`, selected: s === 5 }));
}

// ---------- gallery ----------

const cardEls = new Map(); // item id -> { el, item, signature }

function setGalleryView(view) {
  galleryView = view;
  writeStore(STORE.view, view);
  renderGallery();
}

document.querySelectorAll(".gallery-tab").forEach((tab) =>
  tab.addEventListener("click", () => setGalleryView(tab.dataset.gview))
);

function aspectFromRatio(ratio) {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(ratio || "");
  return match ? `${match[1]} / ${match[2]}` : "16 / 9";
}

// A card is rebuilt only when this changes; message updates patch the text in place.
function cardSignature(item) {
  return `${item.status}|${item.url || ""}|${item.requestId ? "r" : ""}`;
}

// Brings the grid in line with the gallery while leaving unchanged cards alone.
// Rebuilding a card restarts its video and kills any drag that began on it, so
// only cards that are new or have changed state are touched.
function renderGallery() {
  document.querySelectorAll(".gallery-tab").forEach((tab) => {
    const view = tab.dataset.gview;
    const count = gallery.filter((g) => g.kind === view).length;
    tab.textContent = `${view === "image" ? "Images" : "Videos"} (${count})`;
    tab.classList.toggle("active", view === galleryView);
    tab.setAttribute("aria-pressed", String(view === galleryView));
  });

  // current view only; newest first
  const items = gallery.filter((g) => g.kind === galleryView).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  $("download-all").hidden = !items.some((item) => item.status === "done");
  $("gallery-empty").hidden = items.length > 0;
  $("gallery-empty").textContent =
    galleryView === "image" ? "No images yet — generate something ✨" : "No videos yet — animate an image 🐴";

  const grid = $("gallery");
  const wanted = new Set(items.map((item) => item.id));
  for (const [id, entry] of cardEls) {
    if (!wanted.has(id)) {
      entry.el.remove();
      cardEls.delete(id);
    }
  }

  let cursor = grid.firstElementChild;
  for (const item of items) {
    const signature = cardSignature(item);
    let entry = cardEls.get(item.id);
    if (entry && (entry.signature !== signature || entry.item !== item)) {
      if (entry.el === cursor) cursor = cursor.nextElementSibling;
      entry.el.remove();
      entry = null;
    }
    if (!entry) {
      entry = { el: buildCard(item), item, signature };
      cardEls.set(item.id, entry);
    }
    if (entry.el === cursor) cursor = cursor.nextElementSibling;
    else grid.insertBefore(entry.el, cursor);
  }
  updateStoryBadges();
}

function setMessage(item, message) {
  item.message = message;
  const text = cardEls.get(item.id)?.el.querySelector(".placeholder-text");
  if (text) text.textContent = message;
}

// The file behind a card can no longer be loaded (fal deleted it, or the link
// is dead). Its settings can still be reused, but the media itself cannot.
function markMissing(card, media) {
  if (card.classList.contains("missing")) return;
  card.classList.add("missing");
  card.classList.remove("draggable");
  card.draggable = false;
  media.replaceWith(h("div", { class: "placeholder", text: "This file is no longer available from fal.ai." }));
  card.querySelectorAll(".actions button.needs-file").forEach((button) => (button.disabled = true));
}

function buildCard(item) {
  const card = h("div", { class: `card ${item.status}` });
  const done = item.status === "done";

  if (done) {
    card.draggable = true;
    card.classList.add("draggable");
    card.addEventListener("dragstart", (e) => {
      e.dataTransfer.effectAllowed = "copy";
      e.dataTransfer.setData(item.kind === "video" ? VIDEO_MIME : GALLERY_MIME, JSON.stringify({ url: item.url, prompt: item.prompt }));
      e.dataTransfer.setData("text/plain", item.url);
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
  }

  if (!done) {
    const placeholder = h("div", { class: "placeholder" }, h("span", { class: "placeholder-text", text: item.message || "Generating…" }));
    placeholder.style.aspectRatio = item.aspect || "16 / 9";
    card.append(placeholder);
  } else if (item.kind === "video") {
    const video = h("video", { src: item.url, controls: true, loop: true, playsInline: true, preload: "metadata" });
    if (item.width && item.height) video.style.aspectRatio = `${item.width} / ${item.height}`;
    video.addEventListener("error", () => markMissing(card, video));
    card.append(video);
  } else {
    const img = h("img", { src: item.url, alt: item.prompt || "Generated image", loading: "lazy", decoding: "async" });
    if (item.width && item.height) {
      img.width = item.width;
      img.height = item.height;
    }
    img.addEventListener("error", () => markMissing(card, img));
    card.append(img);
  }

  const promptText = item.prompt || (item.kind === "video" ? "(image-to-video)" : "");
  const actions = h("div", { class: "actions" });
  const remove = () => removeItem(item);

  if (done) {
    if (item.kind === "image") {
      actions.append(
        iconButton("🐴", "Animate with Happy Horse", () => {
          setVideoSource(item.url);
          setMode("video");
        }, "needs-file"),
        iconButton("🍌", "Use as a reference image", () => {
          setMode("image");
          addRef(item.url);
        }, "needs-file"),
        iconButton("🎬", "Add to the story", () => addShot(item), "needs-file")
      );
    }
    actions.append(
      iconButton("↺", "Reuse these settings", () => reuseSettings(item)),
      iconButton("⬇", "Download", (e) => downloadItem(item, e.currentTarget), "needs-file"),
      iconButton("🗑", "Remove from gallery", remove, "delete")
    );
  } else if (item.status === "pending") {
    // Nothing to cancel until fal has accepted the job and given it an id.
    if (item.requestId) actions.append(h("button", { type: "button", text: "Cancel", on: { click: () => cancelJob(item) } }));
  } else {
    if (item.status === "stalled") {
      actions.append(h("button", { type: "button", text: "Retry", on: { click: () => resumeJob(item) } }));
    }
    actions.append(
      iconButton("↺", "Reuse these settings", () => reuseSettings(item)),
      iconButton("🗑", "Remove from gallery", remove, "delete")
    );
  }

  card.append(h("div", { class: "meta" }, h("div", { class: "prompt", text: promptText, title: promptText }), actions));
  return card;
}

// Patch the 🎬 shot-number badges in place (never rebuilds cards — see renderGallery).
function updateStoryBadges() {
  for (const { el, item } of cardEls.values()) {
    el.querySelector(".in-story")?.remove();
    if (item.status !== "done") continue;
    const numbers = [];
    story.forEach((shot, i) => {
      if ((item.kind === "image" ? shot.url : shot.videoUrl) === item.url) numbers.push(i + 1);
    });
    if (numbers.length) el.append(h("span", { class: "in-story", text: `🎬 ${numbers.join(", ")}` }));
  }
}

function removeItem(item) {
  gallery = gallery.filter((g) => g !== item);
  saveGallery();
  renderGallery();
}

$("clear-gallery").addEventListener("click", () => {
  // Jobs still generating are kept: removing them would throw away a paid result.
  const removable = (g) => g.kind === galleryView && (g.status === "done" || g.status === "error");
  const count = gallery.filter(removable).length;
  if (count && confirm(`Remove ${count} ${galleryView === "image" ? "image" : "video"}${count > 1 ? "s" : ""} from the gallery?`)) {
    gallery = gallery.filter((g) => !removable(g));
    saveGallery();
    renderGallery();
  }
});

function setSeedField(id, seed) {
  $(id).value = Number.isInteger(seed) ? String(seed) : "";
}

// Puts a card's prompt and parameters back into the form it came from.
function reuseSettings(item) {
  const params = item.params || {};
  if (item.kind === "image") {
    setMode("image");
    $("img-prompt").value = item.prompt;
    if (params.aspect_ratio) setSelect("img-aspect", params.aspect_ratio);
    if (params.resolution) setSelect("img-resolution", params.resolution);
    if (params.num_images) setSelect("img-num", params.num_images);
    if (params.output_format) setSelect("img-format", params.output_format);
    setSeedField("img-seed", params.seed);
    refImages = [...(params.refs || [])];
    renderRefs();
    if (params.refsOmitted) {
      toast(`${params.refsOmitted} uploaded reference image${params.refsOmitted > 1 ? "s were" : " was"} not saved with this card — add ${params.refsOmitted > 1 ? "them" : "it"} again to reproduce it.`);
    }
    $("img-prompt").focus();
  } else {
    setMode("video");
    $("vid-prompt").value = item.prompt;
    if (params.resolution) setSelect("vid-resolution", params.resolution);
    if (params.duration) setSelect("vid-duration", params.duration);
    setSeedField("vid-seed", params.seed);
    if (item.sourceUrl) setVideoSource(item.sourceUrl);
    else toast("The first frame for this video was an upload and wasn't saved — add it again.");
    $("vid-prompt").focus();
  }
}

const FILE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

function downloadName(item, mimeType) {
  const fromUrl = /\.([a-z0-9]{2,5})$/i.exec(new URL(item.url).pathname)?.[1]?.toLowerCase();
  const ext = FILE_EXTENSIONS[mimeType] || fromUrl || (item.kind === "video" ? "mp4" : "png");
  const stamp = new Date(item.ts || Date.now()).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `cinefable-${item.kind}-${stamp}.${ext}`;
}

// Saves the file to the downloads folder. Resolves false if it couldn't be read.
async function saveFile(item) {
  try {
    const resp = await fetch(item.url, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!resp.ok) return false;
    const blob = await resp.blob();
    const href = URL.createObjectURL(blob);
    const link = h("a", { href, download: downloadName(item, blob.type) });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    return true;
  } catch {
    return false;
  }
}

// If the CDN won't let the page read the file, open it in a new tab instead.
async function downloadItem(item, button) {
  button.disabled = true;
  if (!(await saveFile(item))) window.open(item.url, "_blank", "noopener,noreferrer");
  button.disabled = false;
}

// The gallery only links to fal's copies, which fal can delete. This saves
// everything in the current view to disk in one go.
$("download-all").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  const items = gallery.filter((g) => g.kind === galleryView && g.status === "done");
  if (!items.length) return;
  const label = button.textContent;
  button.disabled = true;
  let saved = 0;
  for (const [i, item] of items.entries()) {
    button.textContent = `Saving ${i + 1}/${items.length}…`;
    if (await saveFile(item)) saved += 1;
    await sleep(300); // browsers drop downloads that are fired too close together
  }
  button.textContent = label;
  button.disabled = false;
  const missed = items.length - saved;
  toast(
    missed
      ? `Saved ${saved} of ${items.length}. ${missed} could not be downloaded — the file may be gone, or open it with ⬇ instead.`
      : `Saved ${saved} file${saved > 1 ? "s" : ""} to your downloads folder.`
  );
});

// ---------- jobs ----------

const activePolls = new Set(); // ids of items with a running poll loop

function isLive(item) {
  return item.status === "pending" && gallery.includes(item);
}

function runningMessage(item) {
  return item.kind === "video" ? "Generating video — this can take a few minutes…" : "Generating…";
}

function megabytes(bytes) {
  return (bytes / 1_000_000).toFixed(1);
}

// Submits a job and starts following it. Problems before fal accepts the job
// are shown in the form, since there is nothing to keep a card for.
async function startJob({ kind, endpoint, input, prompt, aspect, params, sourceUrl = null, shotId = null }) {
  const errorKey = kind === "image" ? "img" : "vid";
  const button = $(`${errorKey}-generate`);
  formError(errorKey, "");

  const payload = JSON.stringify({ endpoint, input });
  const size = new Blob([payload]).size;
  if (size > server.maxBodyBytes) {
    return formError(
      errorKey,
      `These images are too large to send together (${megabytes(size)} MB; the limit is ${megabytes(server.maxBodyBytes)} MB). Remove one or use smaller files.`
    );
  }

  const item = {
    id: crypto.randomUUID(),
    kind,
    status: "pending",
    prompt,
    aspect,
    ts: Date.now(),
    message: "Sending…",
    endpoint,
    requestId: null,
    params,
    sourceUrl,
    shotId,
  };
  gallery.unshift(item);
  setGalleryView(kind); // jump to the view where the new card appears
  button.disabled = true;
  try {
    const requestId = cleanId((await api("/api/submit", { body: payload })).requestId);
    if (!requestId) throw new ApiError("The server sent an unexpected response.");
    item.requestId = requestId;
    item.message = runningMessage(item);
    saveGallery();
    renderGallery();
    trackJob(item);
  } catch (err) {
    removeItem(item);
    formError(errorKey, err.message);
    if (needsCredentials(err)) openKeySettings();
  } finally {
    button.disabled = false;
  }
}

// Polls until the job ends. Brief outages are retried with a growing delay; if
// contact stays lost the card is parked ("stalled") with a Retry button rather
// than marked failed, because the job itself is still running at fal.
async function trackJob(item, { immediate = false } = {}) {
  if (activePolls.has(item.id)) return;
  activePolls.add(item.id);
  const { intervalMs, timeoutMs } = POLL[item.kind];
  const startedAt = Date.now();
  let failures = 0;
  let delay = immediate ? 0 : intervalMs;
  try {
    for (;;) {
      await sleep(delay);
      delay = intervalMs;
      if (!isLive(item)) return;

      let data;
      try {
        data = await api("/api/poll", { body: { endpoint: item.endpoint, requestId: item.requestId } });
      } catch (err) {
        if (!isLive(item)) return;
        if (needsCredentials(err)) {
          openKeySettings();
          return stallJob(item, err.message);
        }
        if (!err.retryable) return failJob(item, err.message);
        failures += 1;
        if (failures > MAX_POLL_FAILURES) {
          return stallJob(item, `${err.message} The job may still be running — retry to check on it.`);
        }
        delay = Math.min(intervalMs * 2 ** failures, 60_000);
        setMessage(item, `Connection problem — retrying (${failures}/${MAX_POLL_FAILURES})…`);
        continue;
      }
      if (!isLive(item)) return;
      failures = 0;

      if (data.status === "COMPLETED") return finishJob(item, data.result || {});
      if (data.status === "FAILED") {
        return failJob(item, typeof data.error === "string" && data.error ? data.error : "Generation failed.");
      }
      if (Date.now() - startedAt > timeoutMs) {
        return stallJob(item, `Still not finished after ${Math.round(timeoutMs / 60_000)} minutes. Retry to keep waiting.`);
      }
      if (data.status === "IN_QUEUE") {
        setMessage(item, Number.isInteger(data.queuePosition) ? `In queue (position ${data.queuePosition})…` : "In queue…");
      } else {
        setMessage(item, runningMessage(item));
      }
    }
  } finally {
    activePolls.delete(item.id);
  }
}

function finishJob(item, result) {
  if (item.kind === "image") {
    const images = (Array.isArray(result.images) ? result.images : []).filter((img) => isRemoteUrl(img?.url));
    if (!images.length) return failJob(item, "No images were returned.");
    // Replace the pending card with one card per generated image.
    const now = Date.now();
    const cards = images.map((img) => ({
      id: crypto.randomUUID(),
      kind: "image",
      status: "done",
      url: img.url,
      width: cleanSize(img.width),
      height: cleanSize(img.height),
      prompt: item.prompt,
      ts: now,
      params: item.params,
      sourceUrl: null,
    }));
    gallery.splice(gallery.indexOf(item), 1, ...cards);
  } else {
    const video = result.video;
    if (!isRemoteUrl(video?.url)) return failJob(item, "No video was returned.");
    Object.assign(item, {
      status: "done",
      url: video.url,
      width: cleanSize(video.width),
      height: cleanSize(video.height),
      ts: Date.now(),
      message: null,
    });
    // Record the seed fal actually used so "reuse settings" reproduces the clip.
    if (Number.isInteger(result.seed)) item.params = { ...item.params, seed: result.seed };
    attachVideoToStory(item);
  }
  saveGallery();
  renderGallery();
}

function failJob(item, message) {
  item.status = "error";
  item.message = `⚠ ${message}`;
  saveGallery();
  renderGallery();
}

function stallJob(item, message) {
  item.status = "stalled";
  item.message = `⏸ ${message}`;
  renderGallery();
}

function resumeJob(item) {
  if (item.status !== "stalled") return;
  item.status = "pending";
  item.message = "Reconnecting…";
  renderGallery();
  trackJob(item, { immediate: true });
}

function resumeStalledJobs() {
  gallery.filter((g) => g.status === "stalled").forEach(resumeJob);
}

async function cancelJob(item) {
  if (!isLive(item) || !item.requestId) return;
  setMessage(item, "Cancelling…");
  let outcome;
  try {
    outcome = (await api("/api/cancel", { body: { endpoint: item.endpoint, requestId: item.requestId } })).status;
  } catch (err) {
    if (isLive(item)) setMessage(item, runningMessage(item));
    return toast(`Couldn't cancel: ${err.message}`);
  }
  if (outcome === "ALREADY_COMPLETED") {
    // Too late to cancel; the poll loop will pick up the finished result.
    return toast("That job had already finished, so it was not cancelled.");
  }
  if (!isLive(item)) return; // it finished while the cancel was in flight; keep the result
  removeItem(item);
  if (outcome === "CANCELLATION_REQUESTED") {
    toast("The job was already running. fal.ai was asked to stop it, but it may still finish and be billed.");
  }
}

function parseSeed(id) {
  const raw = $(id).value.trim();
  if (!raw) return { seed: null };
  const seed = Number(raw);
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) return { error: `Seed must be a whole number from 0 to ${MAX_SEED}.` };
  return { seed };
}

// ----- Mode 1: image generation -----
$("form-image").addEventListener("submit", (e) => {
  e.preventDefault();
  const prompt = $("img-prompt").value.trim();
  if (prompt.length < 3) return formError("img", "Enter a prompt first (at least 3 characters).");
  const { seed, error } = parseSeed("img-seed");
  if (error) return formError("img", error);

  const useEdit = refImages.length > 0;
  const aspectRatio = $("img-aspect").value;
  const input = {
    prompt,
    num_images: parseInt($("img-num").value, 10),
    aspect_ratio: aspectRatio,
    resolution: $("img-resolution").value,
    output_format: $("img-format").value,
  };
  if (seed !== null) input.seed = seed;
  if (useEdit) input.image_urls = [...refImages];

  // Saved with the card so it can be reproduced. Uploaded images are too big
  // for browser storage, so only their count is remembered.
  const savedRefs = refImages.filter(isRemoteUrl);
  const params = {
    aspect_ratio: aspectRatio,
    resolution: input.resolution,
    num_images: input.num_images,
    output_format: input.output_format,
    refs: savedRefs,
    refsOmitted: refImages.length - savedRefs.length,
  };
  if (seed !== null) params.seed = seed;

  startJob({
    kind: "image",
    endpoint: useEdit ? ENDPOINTS.imageEdit : ENDPOINTS.imageText,
    input,
    prompt,
    aspect: aspectFromRatio(aspectRatio),
    params,
  });
});

// ----- Mode 2: image-to-video -----
$("form-video").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!videoSource) return formError("vid", "Add a first-frame image first.");
  const { seed, error } = parseSeed("vid-seed");
  if (error) return formError("vid", error);

  const prompt = $("vid-prompt").value.trim();
  const input = {
    image_url: videoSource,
    resolution: $("vid-resolution").value,
    duration: parseInt($("vid-duration").value, 10),
  };
  if (prompt) input.prompt = prompt;
  if (seed !== null) input.seed = seed;

  const params = { resolution: input.resolution, duration: input.duration };
  if (seed !== null) params.seed = seed;

  startJob({
    kind: "video",
    endpoint: ENDPOINTS.video,
    input,
    prompt,
    aspect: "16 / 9",
    params,
    sourceUrl: isRemoteUrl(videoSource) ? videoSource : null,
    shotId: videoShotId,
  });
});

// ---------- drag & drop ----------

const GALLERY_MIME = "application/x-cinefable"; // a gallery image (or a story shot's image)
const VIDEO_MIME = "application/x-cinefable-video"; // a gallery video
const SHOT_MIME = "application/x-cinefable-shot"; // a story shot being reordered

// Drags can start on any page, so the payload is checked like any other outside input.
function dragPayload(e, mime) {
  try {
    const data = JSON.parse(e.dataTransfer.getData(mime));
    return isRemoteUrl(data?.url) ? { url: data.url, prompt: cleanText(data.prompt) } : null;
  } catch {
    return null;
  }
}

// Accepts gallery image drags and highlights the target while hovering.
function makeImageDropzone(el, onDrop) {
  el.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes(GALLERY_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    el.classList.add("drag-over");
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) el.classList.remove("drag-over");
  });
  el.addEventListener("drop", (e) => {
    el.classList.remove("drag-over");
    if (!e.dataTransfer.types.includes(GALLERY_MIME)) return;
    e.preventDefault();
    const image = dragPayload(e, GALLERY_MIME);
    if (image) onDrop(image);
  });
}

makeImageDropzone($("ref-dropzone"), (image) => addRef(image.url)); // -> nano banana reference slot
makeImageDropzone($("vid-source"), (image) => setVideoSource(image.url)); // -> happy horse first frame

// ---------- story panel ----------

const strip = $("story-strip");
let dragShotIndex = null;
let pendingStoryRender = false; // re-render deferred until dragend (see requestStoryRender)

// The newest finished video made from this image, if there is one.
function latestVideoFor(imageUrl) {
  return gallery
    .filter((g) => g.kind === "video" && g.status === "done" && g.sourceUrl === imageUrl)
    .sort((a, b) => b.ts - a.ts)[0];
}

function addShot(image, index = story.length) {
  story.splice(index, 0, {
    id: crypto.randomUUID(),
    url: image.url,
    prompt: cleanText(image.prompt),
    videoUrl: latestVideoFor(image.url)?.url || null,
  });
  storyChanged();
}

// A finished video lands on the shot it was made for, and on any other shot
// that shows the same image and has no video yet.
function attachVideoToStory(video) {
  let changed = false;
  for (const shot of story) {
    const targeted = video.shotId && shot.id === video.shotId;
    const sameImage = !shot.videoUrl && video.sourceUrl && shot.url === video.sourceUrl;
    if (targeted || sameImage) {
      shot.videoUrl = video.url;
      changed = true;
    }
  }
  if (changed) storyChanged();
}

function storyChanged() {
  saveStory();
  requestStoryRender();
}

// Rebuilding the strip removes the shot being dragged, which wedges the
// browser's drag session, so while a shot is in the air the rebuild waits.
function requestStoryRender() {
  if (dragShotIndex !== null) {
    pendingStoryRender = true;
    return;
  }
  renderStory();
  updateStoryBadges();
}

function moveShot(from, to) {
  if (to < 0 || to >= story.length) return;
  story.splice(to, 0, story.splice(from, 1)[0]);
  storyChanged();
}

function buildShot(shot, i) {
  const n = i + 1;
  // Keep keyboard focus on the shot that moved. At either end of the list the
  // button just used is disabled, so focus falls to the opposite one.
  const moveAndFocus = (to, selector) => {
    moveShot(i, to);
    const moved = strip.querySelectorAll(".shot")[to];
    (moved?.querySelector(`${selector}:not(:disabled)`) || moved?.querySelector(".shot-tools button:not(:disabled)"))?.focus();
  };
  const up = iconButton("↑", `Move shot ${n} up`, () => moveAndFocus(i - 1, ".shot-up"), "shot-up");
  const down = iconButton("↓", `Move shot ${n} down`, () => moveAndFocus(i + 1, ".shot-down"), "shot-down");
  up.disabled = i === 0;
  down.disabled = i === story.length - 1;

  const el = h(
    "div",
    { class: "shot", draggable: true, title: shot.prompt },
    h("img", { src: shot.url, alt: `Shot ${n}`, loading: "lazy" }),
    h("span", { class: "shot-number", text: String(n) }),
    iconButton("×", `Remove shot ${n}`, () => {
      story.splice(i, 1);
      storyChanged();
    }, "shot-remove"),
    shot.videoUrl &&
      h("button", {
        type: "button",
        class: "shot-video",
        text: "▶ video ×",
        title: `Remove the video from shot ${n}`,
        "aria-label": `Shot ${n} has a video. Remove it`,
        on: {
          click: () => {
            shot.videoUrl = null;
            storyChanged();
          },
        },
      }),
    h(
      "div",
      { class: "shot-tools" },
      up,
      down,
      iconButton("🐴", `Animate shot ${n}`, () => {
        setVideoSource(shot.url, shot.id);
        setMode("video");
        $("vid-prompt").focus();
      })
    )
  );

  el.addEventListener("dragstart", (e) => {
    dragShotIndex = i;
    // move = reorder within the strip; copy = drop onto the image inputs
    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData(SHOT_MIME, String(i));
    e.dataTransfer.setData(GALLERY_MIME, JSON.stringify({ url: shot.url, prompt: shot.prompt }));
    el.classList.add("dragging");
  });
  el.addEventListener("dragend", () => {
    dragShotIndex = null;
    el.classList.remove("dragging");
    clearDropIndicators();
    if (pendingStoryRender) {
      pendingStoryRender = false;
      // Rebuild outside the dragend dispatch — removing the source element
      // while its own dragend is firing wedges Chromium's drag session.
      setTimeout(requestStoryRender, 0);
    }
  });
  return el;
}

function renderStory() {
  strip.querySelectorAll(".shot").forEach((s) => s.remove());
  $("story-hint").hidden = story.length > 0;
  $("story-count").textContent = story.length ? `${story.length} shot${story.length > 1 ? "s" : ""}` : "";
  $("story-play").disabled = story.length === 0;
  strip.append(...story.map(buildShot));
  updateShotNote();
}

// Figure out where a drop at clientY lands in the vertical shot list.
function dropIndexAt(clientY) {
  const shots = [...strip.querySelectorAll(".shot")];
  for (let i = 0; i < shots.length; i++) {
    const r = shots[i].getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return i;
  }
  return shots.length;
}

function clearDropIndicators() {
  strip.querySelectorAll(".shot").forEach((s) => s.classList.remove("drop-before", "drop-after", "drop-target"));
}

// The strip accepts gallery images (insert), its own shots (reorder) and
// gallery videos (attach to the shot they are dropped on).
strip.addEventListener("dragover", (e) => {
  const types = e.dataTransfer.types;
  const isShot = types.includes(SHOT_MIME) && dragShotIndex !== null;
  const isVideo = types.includes(VIDEO_MIME);
  if (!isShot && !isVideo && !types.includes(GALLERY_MIME)) return;
  e.preventDefault();
  clearDropIndicators();
  if (isVideo) {
    e.dataTransfer.dropEffect = "copy";
    e.target.closest?.(".shot")?.classList.add("drop-target");
    return;
  }
  e.dataTransfer.dropEffect = isShot ? "move" : "copy";
  strip.classList.add("drag-over");
  const idx = dropIndexAt(e.clientY);
  const shots = strip.querySelectorAll(".shot");
  if (shots.length) {
    if (idx < shots.length) shots[idx].classList.add("drop-before");
    else shots[shots.length - 1].classList.add("drop-after");
  }
});
strip.addEventListener("dragleave", (e) => {
  if (!strip.contains(e.relatedTarget)) {
    strip.classList.remove("drag-over");
    clearDropIndicators();
  }
});
strip.addEventListener("drop", (e) => {
  strip.classList.remove("drag-over");
  clearDropIndicators();
  const types = e.dataTransfer.types;
  let idx = dropIndexAt(e.clientY);

  if (types.includes(SHOT_MIME) && dragShotIndex !== null) {
    e.preventDefault();
    const [moved] = story.splice(dragShotIndex, 1);
    if (idx > dragShotIndex) idx--;
    story.splice(idx, 0, moved);
    storyChanged(); // the dragged shot must stay in the DOM until dragend, so this defers
    return;
  }

  if (types.includes(VIDEO_MIME)) {
    e.preventDefault();
    const video = dragPayload(e, VIDEO_MIME);
    const target = e.target.closest?.(".shot");
    const shot = target ? story[[...strip.querySelectorAll(".shot")].indexOf(target)] : null;
    if (!video) return;
    if (!shot) return toast("Drop a video onto a shot to attach it.");
    shot.videoUrl = video.url;
    storyChanged();
    return;
  }

  if (types.includes(GALLERY_MIME)) {
    e.preventDefault();
    const image = dragPayload(e, GALLERY_MIME);
    if (image) addShot(image, idx);
  }
});

$("story-clear").addEventListener("click", () => {
  if (story.length && confirm("Remove all shots from the story?")) {
    story = [];
    storyChanged();
  }
});

// ---------- story player ----------

const playerDialog = $("player");
const playerVideo = $("player-video");
const playerImage = $("player-image");
const player = { index: 0, ended: false, paused: false, timer: null, stillLeft: 0, stillStarted: 0 };
const preloader = h("video", { preload: "auto", muted: true }); // warms up the next shot's video

function updatePlayerToggle() {
  const [icon, label] = player.ended ? ["↺", "Replay"] : player.paused ? ["▶", "Play"] : ["⏸", "Pause"];
  const button = $("player-toggle");
  button.textContent = icon;
  button.title = label;
  button.setAttribute("aria-label", label);
}

function stopPlayerVideo() {
  playerVideo.pause();
  playerVideo.hidden = true;
  playerVideo.removeAttribute("src");
  playerVideo.removeAttribute("poster");
  playerVideo.load();
}

function startStillTimer() {
  player.stillStarted = performance.now();
  player.timer = setTimeout(advancePlayer, player.stillLeft);
}

function showStill(shot) {
  stopPlayerVideo();
  playerImage.src = shot.url;
  playerImage.hidden = false;
  player.stillLeft = STILL_SHOT_MS;
  startStillTimer();
}

function showShot(index) {
  clearTimeout(player.timer);
  const shot = story[index];
  if (!shot) return playerDialog.close();
  Object.assign(player, { index, ended: false, paused: false });
  $("player-caption").textContent = `Shot ${index + 1} of ${story.length}${shot.prompt ? ` — ${shot.prompt}` : ""}`;

  if (shot.videoUrl) {
    playerImage.hidden = true;
    playerVideo.hidden = false;
    playerVideo.poster = shot.url;
    playerVideo.src = shot.videoUrl;
    playerVideo.play().catch((err) => {
      // The browser refused to start playback by itself: wait for the Play button.
      if (err?.name === "NotAllowedError" && player.index === index) {
        player.paused = true;
        updatePlayerToggle();
      }
    });
  } else {
    showStill(shot);
  }

  const next = story[index + 1];
  if (next?.videoUrl) preloader.src = next.videoUrl;
  else if (next) new Image().src = next.url;
  updatePlayerToggle();
}

function advancePlayer() {
  if (player.index + 1 < story.length) return showShot(player.index + 1);
  player.ended = true;
  updatePlayerToggle();
}

function setPlayerPaused(paused) {
  player.paused = paused;
  if (!playerVideo.hidden) {
    if (paused) playerVideo.pause();
    else playerVideo.play().catch(() => {});
  } else if (paused) {
    clearTimeout(player.timer);
    player.stillLeft = Math.max(0, player.stillLeft - (performance.now() - player.stillStarted));
  } else {
    startStillTimer();
  }
  updatePlayerToggle();
}

playerVideo.addEventListener("ended", advancePlayer);
playerVideo.addEventListener("error", () => {
  // The clip is gone or unplayable: hold the shot's still image instead.
  const shot = story[player.index];
  if (playerDialog.open && !playerVideo.hidden && shot) showStill(shot);
});

$("story-play").addEventListener("click", () => {
  if (!story.length) return;
  playerDialog.showModal();
  showShot(0);
});
$("player-toggle").addEventListener("click", () => (player.ended ? showShot(0) : setPlayerPaused(!player.paused)));
$("player-prev").addEventListener("click", () => showShot(Math.max(0, player.index - 1)));
$("player-next").addEventListener("click", () => showShot(Math.min(story.length - 1, player.index + 1)));
$("player-close").addEventListener("click", () => playerDialog.close());
playerDialog.addEventListener("click", (e) => {
  if (e.target === playerDialog) playerDialog.close(); // click on the backdrop
});
playerDialog.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") $("player-prev").click();
  if (e.key === "ArrowRight") $("player-next").click();
});
playerDialog.addEventListener("close", () => {
  clearTimeout(player.timer);
  stopPlayerVideo();
  preloader.removeAttribute("src");
  preloader.load();
  playerImage.hidden = true;
  playerImage.removeAttribute("src");
});

// ---------- init ----------
renderGallery();
renderStory();
initConfig().then(() => {
  // Pick up jobs that were still running when the page was last closed.
  for (const item of gallery) {
    if (item.status === "pending") trackJob(item, { immediate: true });
  }
});
