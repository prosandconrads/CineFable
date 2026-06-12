/* CineFable frontend — two modes (Nano Banana Pro images, Happy Horse video) + gallery. */

const $ = (id) => document.getElementById(id);

const ENDPOINTS = {
  imageText: "fal-ai/nano-banana-pro",
  imageEdit: "fal-ai/nano-banana-pro/edit",
  video: "alibaba/happy-horse/image-to-video",
};

// ---------- state ----------
let refImages = []; // data URIs for nano banana edit mode
let videoSource = null; // data URI or https URL for happy horse first frame
let gallery = JSON.parse(localStorage.getItem("cinefable-gallery") || "[]");

// ---------- API key handling ----------
let hasServerKey = false;

async function initConfig() {
  try {
    const cfg = await (await fetch("/api/config")).json();
    hasServerKey = cfg.hasServerKey;
  } catch {}
  const stored = localStorage.getItem("cinefable-fal-key");
  if (stored) $("fal-key").value = stored;
  updateKeyStatus();
  if (!hasServerKey && !stored) $("key-settings").open = true;
}

function updateKeyStatus() {
  const stored = localStorage.getItem("cinefable-fal-key");
  $("key-status").textContent = stored
    ? "Using key saved in this browser."
    : hasServerKey
      ? "Server has FAL_KEY configured — no key needed here."
      : "No key found. Paste your fal.ai key above.";
}

$("save-key").addEventListener("click", () => {
  const v = $("fal-key").value.trim();
  if (v) localStorage.setItem("cinefable-fal-key", v);
  else localStorage.removeItem("cinefable-fal-key");
  updateKeyStatus();
});

function apiHeaders() {
  const headers = { "Content-Type": "application/json" };
  const stored = localStorage.getItem("cinefable-fal-key");
  if (stored) headers["x-fal-key"] = stored;
  return headers;
}

// ---------- mode tabs ----------
function setMode(mode) {
  document.querySelectorAll(".mode-tab").forEach((t) => t.classList.toggle("active", t.dataset.mode === mode));
  $("form-image").hidden = mode !== "image";
  $("form-video").hidden = mode !== "video";
}
document.querySelectorAll(".mode-tab").forEach((t) => t.addEventListener("click", () => setMode(t.dataset.mode)));

// ---------- file helpers ----------
function fileToDataUri(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ---------- reference images (image mode) ----------
$("img-ref-input").addEventListener("change", async (e) => {
  for (const file of e.target.files) {
    refImages.push(await fileToDataUri(file));
  }
  e.target.value = "";
  renderRefs();
});

function renderRefs() {
  const grid = $("img-refs");
  grid.innerHTML = "";
  refImages.forEach((uri, i) => {
    const div = document.createElement("div");
    div.className = "ref-thumb";
    div.innerHTML = `<img src="${uri}" alt="reference ${i + 1}" /><button title="Remove">×</button>`;
    div.querySelector("button").addEventListener("click", () => {
      refImages.splice(i, 1);
      renderRefs();
    });
    grid.appendChild(div);
  });
}

// ---------- video source image ----------
$("vid-source-input").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (file) setVideoSource(await fileToDataUri(file));
  e.target.value = "";
});

function setVideoSource(uri) {
  videoSource = uri;
  const box = $("vid-source");
  if (uri) {
    box.classList.remove("empty");
    box.innerHTML = `<img src="${uri}" alt="first frame" /><button class="remove-source">Remove</button>`;
    box.querySelector(".remove-source").addEventListener("click", () => setVideoSource(null));
  } else {
    box.classList.add("empty");
    box.innerHTML = `<label class="upload-tile big" for="vid-source-input">+ Upload image<br /><small>or click 🐴 on a gallery image</small></label>`;
  }
}

// ---------- duration options (Happy Horse: 3–15s) ----------
for (let s = 3; s <= 15; s++) {
  const opt = document.createElement("option");
  opt.value = s;
  opt.textContent = `${s}s`;
  if (s === 5) opt.selected = true;
  $("vid-duration").appendChild(opt);
}

// ---------- gallery ----------
function saveGallery() {
  // Skip pending/error items and avoid persisting huge data URIs.
  const persistable = gallery.filter((g) => g.url && (g.url.startsWith("http") || g.url.startsWith("/exports/")));
  localStorage.setItem("cinefable-gallery", JSON.stringify(persistable.slice(0, 200)));
}

function aspectFromRatio(ratio) {
  if (!ratio || !ratio.includes(":")) return "1 / 1";
  const [w, h] = ratio.split(":");
  return `${w} / ${h}`;
}

let galleryView = localStorage.getItem("cinefable-gallery-view") || "image";

function setGalleryView(view) {
  galleryView = view;
  localStorage.setItem("cinefable-gallery-view", view);
  renderGallery();
}

document.querySelectorAll(".gallery-tab").forEach((t) =>
  t.addEventListener("click", () => setGalleryView(t.dataset.gview))
);

function renderGallery() {
  const el = $("gallery");
  el.innerHTML = "";

  document.querySelectorAll(".gallery-tab").forEach((t) => {
    const count = gallery.filter((g) => g.kind === t.dataset.gview).length;
    t.textContent = `${t.dataset.gview === "image" ? "Images" : "Videos"} (${count})`;
    t.classList.toggle("active", t.dataset.gview === galleryView);
  });

  // current view only; newest first, oldest last
  const items = [...gallery]
    .filter((g) => g.kind === galleryView)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));
  $("gallery-empty").hidden = items.length > 0;
  $("gallery-empty").textContent = galleryView === "image"
    ? "No images yet — generate something ✨"
    : "No videos yet — animate an image 🐴";

  for (const item of items) {
    const card = document.createElement("div");
    card.className = "card" + (item.status === "pending" ? " pending" : "") + (item.status === "error" ? " error" : "");

    if (item.status === "done") {
      card.draggable = true;
      card.classList.add("draggable");
      card.addEventListener("dragstart", (e) => {
        e.dataTransfer.effectAllowed = "copy";
        e.dataTransfer.setData("application/x-cinefable", JSON.stringify({
          kind: item.kind, url: item.url, width: item.width, height: item.height, prompt: item.prompt,
        }));
        e.dataTransfer.setData("text/plain", item.url);
        card.classList.add("dragging");
      });
      card.addEventListener("dragend", () => card.classList.remove("dragging"));
    }

    if (item.status === "pending" || item.status === "error") {
      const ph = document.createElement("div");
      ph.className = "placeholder";
      ph.style.aspectRatio = item.aspect || "16 / 9";
      ph.textContent = item.status === "error" ? `⚠ ${item.message}` : item.message || "Generating…";
      card.appendChild(ph);
    } else if (item.kind === "video") {
      const video = document.createElement("video");
      video.src = item.url;
      video.controls = true;
      video.loop = true;
      video.playsInline = true;
      if (item.width && item.height) video.style.aspectRatio = `${item.width} / ${item.height}`;
      card.appendChild(video);
    } else {
      const img = document.createElement("img");
      img.src = item.url;
      img.alt = item.prompt || "generated image";
      if (item.width && item.height) {
        img.width = item.width;
        img.height = item.height;
      }
      card.appendChild(img);
    }

    const meta = document.createElement("div");
    meta.className = "meta";
    const prompt = document.createElement("div");
    prompt.className = "prompt";
    prompt.textContent = item.prompt || "";
    prompt.title = item.prompt || "";
    meta.appendChild(prompt);

    if (item.status === "done" || item.status === "error") {
      const actions = document.createElement("div");
      actions.className = "actions";
      if (item.status === "done") {
        if (item.kind === "image") {
          const animate = document.createElement("button");
          animate.textContent = "🐴";
          animate.title = "Animate with Happy Horse";
          animate.addEventListener("click", () => {
            setVideoSource(item.url);
            setMode("video");
          });
          actions.appendChild(animate);
        }
        const dl = document.createElement("a");
        dl.textContent = "⬇";
        dl.title = "Download";
        dl.href = item.url;
        dl.target = "_blank";
        dl.rel = "noopener";
        actions.appendChild(dl);
      }
      const del = document.createElement("button");
      del.className = "delete";
      del.textContent = "🗑";
      del.title = "Remove from gallery";
      del.addEventListener("click", () => {
        gallery = gallery.filter((g) => g.id !== item.id);
        saveGallery();
        renderGallery();
      });
      actions.appendChild(del);
      meta.appendChild(actions);
    }

    card.appendChild(meta);
    if (item.status === "done") {
      card.dataset.url = item.url;
      card.dataset.kind = item.kind;
    }
    el.appendChild(card);
  }
  updateStoryBadges();
}

// Patch the 🎬 shot-number badges in place. This must never rebuild the cards:
// replacing a card mid-drag kills the browser's drag session and blocks the next one.
function updateStoryBadges() {
  document.querySelectorAll('#gallery .card[data-kind="image"]').forEach((card) => {
    card.querySelector(".in-story")?.remove();
    const nums = storyNumbersFor(card.dataset.url);
    if (nums.length) {
      card.insertAdjacentHTML("beforeend", `<span class="in-story">🎬 ${nums.join(",")}</span>`);
    }
  });
}

$("clear-gallery").addEventListener("click", () => {
  const inView = gallery.filter((g) => g.kind === galleryView);
  if (inView.length && confirm(`Remove all ${galleryView === "image" ? "images" : "videos"} from the gallery?`)) {
    gallery = gallery.filter((g) => g.kind !== galleryView);
    saveGallery();
    renderGallery();
  }
});

// ---------- generation ----------
async function api(path, body) {
  const resp = await fetch(path, { method: "POST", headers: apiHeaders(), body: JSON.stringify(body) });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error || data.detail?.[0]?.msg || JSON.stringify(data.detail || data));
  return data;
}

function addPending(kind, prompt, aspect) {
  const item = {
    id: crypto.randomUUID(),
    kind,
    status: "pending",
    prompt,
    aspect,
    ts: Date.now(),
    message: kind === "video" ? "Generating video — this can take a few minutes…" : "Generating…",
  };
  gallery.unshift(item);
  setGalleryView(kind); // jump to the view where the new card will appear
  return item;
}

async function pollUntilDone(endpoint, requestId, item, intervalMs) {
  for (;;) {
    await new Promise((r) => setTimeout(r, intervalMs));
    let data;
    try {
      data = await api("/api/poll", { endpoint, requestId });
    } catch (err) {
      item.status = "error";
      item.message = err.message;
      renderGallery();
      return null;
    }
    if (data.status === "COMPLETED") {
      // fal can report COMPLETED with a validation error payload instead of media.
      if (data.result?.detail) {
        const detail = data.result.detail;
        const msg = Array.isArray(detail) ? detail.map((d) => d.msg).join("; ") : JSON.stringify(detail);
        item.status = "error";
        item.message = msg;
        renderGallery();
        return null;
      }
      return data.result;
    }
    if (data.status === "IN_QUEUE" && data.queue_position != null) {
      item.message = `In queue (position ${data.queue_position})…`;
      renderGallery();
    }
  }
}

function failItem(item, err) {
  item.status = "error";
  item.message = err.message || "Generation failed";
  renderGallery();
}

// ----- Mode 1: image generation -----
$("img-generate").addEventListener("click", async () => {
  const prompt = $("img-prompt").value.trim();
  if (!prompt) return alert("Enter a prompt first.");

  const useEdit = refImages.length > 0;
  const endpoint = useEdit ? ENDPOINTS.imageEdit : ENDPOINTS.imageText;
  const aspectRatio = $("img-aspect").value;
  const input = {
    prompt,
    num_images: parseInt($("img-num").value, 10),
    aspect_ratio: aspectRatio,
    resolution: $("img-resolution").value,
    output_format: $("img-format").value,
  };
  if ($("img-seed").value) input.seed = parseInt($("img-seed").value, 10);
  if (useEdit) input.image_urls = refImages;

  const item = addPending("image", prompt, aspectFromRatio(aspectRatio === "auto" ? "16:9" : aspectRatio));
  const btn = $("img-generate");
  btn.disabled = true;
  try {
    const { request_id } = await api("/api/submit", { endpoint, input });
    btn.disabled = false;
    const result = await pollUntilDone(endpoint, request_id, item, 2500);
    if (!result) return;
    const images = result.images || [];
    if (!images.length) throw new Error("No images returned");
    // Replace the pending card with one card per generated image.
    const idx = gallery.indexOf(item);
    const cards = images.map((img) => ({
      id: crypto.randomUUID(),
      kind: "image",
      status: "done",
      url: img.url,
      width: img.width,
      height: img.height,
      prompt,
      ts: Date.now(),
    }));
    gallery.splice(idx, 1, ...cards);
    saveGallery();
    renderGallery();
  } catch (err) {
    btn.disabled = false;
    failItem(item, err);
  }
});

// ----- Mode 2: image-to-video -----
$("vid-generate").addEventListener("click", async () => {
  if (!videoSource) return alert("Add a first-frame image first.");

  const prompt = $("vid-prompt").value.trim();
  const input = {
    image_url: videoSource,
    resolution: $("vid-resolution").value,
    duration: parseInt($("vid-duration").value, 10),
  };
  if (prompt) input.prompt = prompt;
  if ($("vid-seed").value) input.seed = parseInt($("vid-seed").value, 10);

  const item = addPending("video", prompt || "(image-to-video)", "16 / 9");
  const btn = $("vid-generate");
  btn.disabled = true;
  try {
    const { request_id } = await api("/api/submit", { endpoint: ENDPOINTS.video, input });
    btn.disabled = false;
    const result = await pollUntilDone(ENDPOINTS.video, request_id, item, 5000);
    if (!result) return;
    const video = result.video;
    if (!video?.url) throw new Error("No video returned");
    Object.assign(item, {
      status: "done",
      url: video.url,
      width: video.width,
      height: video.height,
      ts: Date.now(),
    });
    saveGallery();
    renderGallery();
  } catch (err) {
    btn.disabled = false;
    failItem(item, err);
  }
});

// ---------- drag & drop from gallery ----------
const GALLERY_MIME = "application/x-cinefable";

function galleryPayload(e) {
  try {
    return JSON.parse(e.dataTransfer.getData(GALLERY_MIME));
  } catch {
    return null;
  }
}

// Accepts gallery drags of a given kind and highlights the target while hovering.
function makeDropzone(el, kind, onDrop) {
  el.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes(GALLERY_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    el.classList.add("drag-over");
  });
  el.addEventListener("dragleave", () => el.classList.remove("drag-over"));
  el.addEventListener("drop", (e) => {
    el.classList.remove("drag-over");
    if (!e.dataTransfer.types.includes(GALLERY_MIME)) return;
    e.preventDefault();
    const item = galleryPayload(e);
    if (item && item.kind === kind) onDrop(item, e);
  });
}

// Gallery image -> nano banana reference slot
makeDropzone($("ref-dropzone"), "image", (item) => {
  refImages.push(item.url);
  renderRefs();
});

// Gallery image -> happy horse first frame
makeDropzone($("vid-source"), "image", (item) => setVideoSource(item.url));

// ---------- story panel ----------
let story = JSON.parse(localStorage.getItem("cinefable-story") || "[]");
let dragShotIndex = null;
let pendingStoryRender = false; // strip re-render deferred until dragend (see updateStoryBadges)
const SHOT_MIME = "application/x-cinefable-shot";
localStorage.removeItem("cinefable-timeline"); // leftover from the old NLE panel

function saveStory() {
  localStorage.setItem("cinefable-story", JSON.stringify(story));
}

// 1-based shot numbers where this image appears in the story.
function storyNumbersFor(url) {
  const nums = [];
  story.forEach((s, i) => {
    if (s.url === url) nums.push(i + 1);
  });
  return nums;
}

// Figure out where a drop at clientY lands in the vertical shot list.
function dropIndexAt(clientY) {
  const shots = [...$("story-strip").querySelectorAll(".shot")];
  for (let i = 0; i < shots.length; i++) {
    const r = shots[i].getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return i;
  }
  return shots.length;
}

function clearDropIndicators() {
  $("story-strip").querySelectorAll(".shot").forEach((s) => s.classList.remove("drop-before", "drop-after"));
}

function renderStory() {
  const strip = $("story-strip");
  strip.querySelectorAll(".shot").forEach((s) => s.remove());
  $("story-hint").hidden = story.length > 0;
  $("story-count").textContent = story.length ? `${story.length} shot${story.length > 1 ? "s" : ""}` : "";

  story.forEach((shot, i) => {
    const div = document.createElement("div");
    div.className = "shot";
    div.draggable = true;
    div.title = shot.prompt || "";
    const img = document.createElement("img");
    img.src = shot.url;
    img.alt = `shot ${i + 1}`;
    const number = document.createElement("span");
    number.className = "shot-number";
    number.textContent = String(i + 1);
    const remove = document.createElement("button");
    remove.className = "shot-remove";
    remove.title = "Remove shot";
    remove.textContent = "×";
    div.append(img, number, remove);

    div.querySelector(".shot-remove").addEventListener("click", (e) => {
      e.stopPropagation();
      story.splice(i, 1);
      saveStory();
      renderStory();
      updateStoryBadges();
    });

    div.addEventListener("dragstart", (e) => {
      dragShotIndex = i;
      // move = reorder within the strip; copy = drop onto the image inputs
      e.dataTransfer.effectAllowed = "copyMove";
      e.dataTransfer.setData(SHOT_MIME, String(i));
      e.dataTransfer.setData(GALLERY_MIME, JSON.stringify({ kind: "image", url: shot.url, prompt: shot.prompt }));
      div.classList.add("dragging");
    });
    div.addEventListener("dragend", () => {
      dragShotIndex = null;
      div.classList.remove("dragging");
      clearDropIndicators();
      if (pendingStoryRender) {
        pendingStoryRender = false;
        // Rebuild outside the dragend dispatch — removing the source element
        // while its own dragend is firing wedges Chromium's drag session.
        setTimeout(() => {
          renderStory();
          updateStoryBadges();
        }, 0);
      }
    });

    strip.appendChild(div);
  });
}

// The strip accepts gallery images (insert) and its own shots (reorder).
const strip = $("story-strip");
strip.addEventListener("dragover", (e) => {
  const types = e.dataTransfer.types;
  if (!types.includes(GALLERY_MIME) && !types.includes(SHOT_MIME)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = types.includes(SHOT_MIME) ? "move" : "copy";
  strip.classList.add("drag-over");
  clearDropIndicators();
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
    saveStory();
    // The dragged shot must stay in the DOM until dragend, so rendering waits.
    pendingStoryRender = true;
    return;
  }

  if (types.includes(GALLERY_MIME)) {
    e.preventDefault();
    const item = galleryPayload(e);
    if (!item || item.kind !== "image") return;
    story.splice(idx, 0, {
      id: crypto.randomUUID(),
      url: item.url,
      prompt: item.prompt,
    });
    saveStory();
    renderStory();
    updateStoryBadges();
  }
});

$("story-clear").addEventListener("click", () => {
  if (story.length && confirm("Remove all shots from the story?")) {
    story = [];
    saveStory();
    renderStory();
    updateStoryBadges();
  }
});

// ---------- init ----------
gallery = gallery.map((g) => ({ ...g, status: "done" }));
initConfig();
renderGallery();
renderStory();
