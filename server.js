// CineFable — local server: serves the UI and proxies fal.ai queue API calls.
// Usage: FAL_KEY=your-key node server.js  (or put FAL_KEY=... in a .env file)
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const EXPORTS_DIR = path.join(__dirname, "exports");
const QUEUE_BASE = "https://queue.fal.run";

// Locate ffmpeg/ffprobe even when launched outside an interactive shell.
function findBinary(name) {
  const candidates = [
    process.env[`${name.toUpperCase()}_PATH`],
    path.join(os.homedir(), ".local/bin", name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return name; // fall back to PATH lookup
}
const FFMPEG = findBinary("ffmpeg");
const FFPROBE = findBinary("ffprobe");

function run(cmd, args, timeout = 300000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(cmd)} failed: ${(stderr || err.message).slice(-2000)}`));
      else resolve(stdout);
    });
  });
}

// Load FAL_KEY from environment, falling back to a .env file next to this script.
function loadFalKey() {
  if (process.env.FAL_KEY) return process.env.FAL_KEY.trim();
  try {
    const env = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
    const match = env.match(/^\s*FAL_KEY\s*=\s*(.+)\s*$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, "");
  } catch {}
  return null;
}
const SERVER_KEY = loadFalKey();

const MIME = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
};

// Only allow proxying to the two model families this app uses.
const ALLOWED_ENDPOINTS = /^(fal-ai\/nano-banana-pro(\/edit)?|alibaba\/happy-horse\/image-to-video)$/;

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function falKey(req) {
  return SERVER_KEY || req.headers["x-fal-key"] || null;
}

// Queue status/result URLs use only the app's first two path segments
// (e.g. fal-ai/nano-banana-pro/edit -> fal-ai/nano-banana-pro).
function appBase(endpoint) {
  return endpoint.split("/").slice(0, 2).join("/");
}

async function falFetch(url, key, options = {}) {
  const resp = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Key ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: resp.status, data };
}

async function handleApi(req, res, url) {
  if (url.pathname === "/api/config" && req.method === "GET") {
    return json(res, 200, { hasServerKey: !!SERVER_KEY });
  }

  const key = falKey(req);
  if (!key) {
    return json(res, 401, {
      error: "No fal.ai API key. Set FAL_KEY when starting the server, or enter a key in the app settings.",
    });
  }

  // Submit a generation job to the fal queue.
  if (url.pathname === "/api/submit" && req.method === "POST") {
    const { endpoint, input } = JSON.parse(await readBody(req));
    if (!ALLOWED_ENDPOINTS.test(endpoint)) {
      return json(res, 400, { error: `Endpoint not allowed: ${endpoint}` });
    }
    const { status, data } = await falFetch(`${QUEUE_BASE}/${endpoint}`, key, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return json(res, status, data);
  }

  // Poll a job: returns { status, ... } and includes the result when completed.
  if (url.pathname === "/api/poll" && req.method === "POST") {
    const { endpoint, requestId } = JSON.parse(await readBody(req));
    if (!ALLOWED_ENDPOINTS.test(endpoint)) {
      return json(res, 400, { error: `Endpoint not allowed: ${endpoint}` });
    }
    const base = `${QUEUE_BASE}/${appBase(endpoint)}/requests/${encodeURIComponent(requestId)}`;
    const statusResp = await falFetch(`${base}/status`, key);
    if (statusResp.status !== 200) return json(res, statusResp.status, statusResp.data);
    if (statusResp.data.status === "COMPLETED") {
      const resultResp = await falFetch(base, key);
      return json(res, resultResp.status, { status: "COMPLETED", result: resultResp.data });
    }
    return json(res, 200, statusResp.data);
  }

  // Stitch timeline clips into a single mp4 with ffmpeg.
  if (url.pathname === "/api/export" && req.method === "POST") {
    const { urls } = JSON.parse(await readBody(req));
    if (!Array.isArray(urls) || urls.length === 0) {
      return json(res, 400, { error: "No clips to export" });
    }
    for (const u of urls) {
      if (u.startsWith("/exports/")) continue; // previously exported local clip
      const host = new URL(u).hostname;
      if (!/(\.|^)fal\.(media|run)$/.test(host)) {
        return json(res, 400, { error: `Clip host not allowed: ${host}` });
      }
    }
    const outUrl = await exportTimeline(urls);
    return json(res, 200, { url: outUrl });
  }

  json(res, 404, { error: "Not found" });
}

async function exportTimeline(urls) {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cinefable-"));
  try {
    // Gather clips: local exports are read from disk, fal clips are downloaded
    // (stripping any #fragment from stored urls).
    const files = [];
    for (let i = 0; i < urls.length; i++) {
      const clean = urls[i].split("#")[0];
      const file = path.join(tmp, `clip${i}.mp4`);
      if (clean.startsWith("/exports/")) {
        const local = path.normalize(path.join(EXPORTS_DIR, clean.slice("/exports/".length)));
        if (!local.startsWith(EXPORTS_DIR)) throw new Error("Invalid local clip path");
        await fs.promises.copyFile(local, file);
      } else {
        const resp = await fetch(clean);
        if (!resp.ok) throw new Error(`Failed to download clip ${i + 1} (HTTP ${resp.status})`);
        await fs.promises.writeFile(file, Buffer.from(await resp.arrayBuffer()));
      }
      files.push(file);
    }

    // Probe: target resolution from the first clip; per-clip audio presence and duration.
    const probe = await run(FFPROBE, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height", "-of", "csv=p=0", files[0],
    ]);
    const [w, h] = probe.trim().split(",").map(Number);
    if (!w || !h) throw new Error("Could not read resolution of first clip");
    const clips = [];
    for (const f of files) {
      const audio = await run(FFPROBE, [
        "-v", "error", "-select_streams", "a",
        "-show_entries", "stream=codec_type", "-of", "csv=p=0", f,
      ]);
      const dur = await run(FFPROBE, [
        "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f,
      ]);
      clips.push({ hasAudio: audio.trim().length > 0, duration: parseFloat(dur) || 1 });
    }

    // Concat filter graph: normalize every clip to the same resolution, fps and
    // audio format; mute clips get matching-length silence so A/V stays in sync.
    const args = [];
    files.forEach((f) => args.push("-i", f));
    let filter = "";
    let concatInputs = "";
    clips.forEach((clip, i) => {
      filter += `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,` +
        `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p,setsar=1[v${i}];`;
      if (clip.hasAudio) {
        filter += `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}];`;
      } else {
        filter += `anullsrc=r=48000:cl=stereo,atrim=0:${clip.duration.toFixed(3)}[a${i}];`;
      }
      concatInputs += `[v${i}][a${i}]`;
    });
    filter += `${concatInputs}concat=n=${files.length}:v=1:a=1[outv][outa]`;

    await fs.promises.mkdir(EXPORTS_DIR, { recursive: true });
    const outName = `cinefable-${new Date().toISOString().replace(/[:.]/g, "-")}.mp4`;
    const outFile = path.join(EXPORTS_DIR, outName);
    args.push(
      "-filter_complex", filter,
      "-map", "[outv]", "-map", "[outa]",
      "-c:v", "libx264", "-preset", "fast", "-crf", "18",
      "-c:a", "aac", "-b:a", "192k",
      "-movflags", "+faststart",
      "-y", outFile,
    );
    await run(FFMPEG, args);
    return `/exports/${outName}`;
  } finally {
    fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function serveStatic(req, res, url) {
  let baseDir = PUBLIC_DIR;
  let relPath = url.pathname === "/" ? "index.html" : url.pathname;
  if (url.pathname.startsWith("/exports/")) {
    baseDir = EXPORTS_DIR;
    relPath = url.pathname.slice("/exports/".length);
  }
  let filePath = path.normalize(path.join(baseDir, relPath));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url);
    }
  } catch (err) {
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`CineFable running at http://localhost:${PORT}`);
  console.log(SERVER_KEY ? "Using FAL_KEY from environment/.env" : "No FAL_KEY found — enter your key in the app settings panel.");
});
