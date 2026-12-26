"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

// 0.75 seconds of solid blue. Generated with ffmpeg's color source and libvpx.
// Keeping this tiny fixture inline avoids a codec toolchain and flaky realtime recording.
const WEBM =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZU" +
  "rmtTrIHNTbuMU6uEElTDZ1OsggEa7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpyrXsYMPQkBNgI1M" +
  "YXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMBZUrmvIrgEAAAAAAAA/14EBc8WIohNYAJ7YRKWcgQAitZyDdW5kiIEAhoVWX1ZQ" +
  "OIOBASPjg4QHc1lA4JCwgUC6gSSagQJVsIRVuYEBElTDZ9hzc6BjwIBnyJpFo4dFTkNPREVSRIeNTGF2ZjYzLjE2LjEwMHNzsmPA" +
  "i2PFiKITWACe2ESlZ8ihRaOHRU5DT0RFUkSHlExhdmM2My4yNC4xMDAgbGlidnB4H0O2dUC+54EAo8GBAACAUAMAnQEqQAAkAABH" +
  "CIWFiIWEiAICAnWqA/gCBwjVZ5mPN9IA/v9NEv/8WFfxYV/FhX/xYV/8/M7txfzmAKOWgQB9ANEBAAUQrAAYABhYL/QACIwAAKOW" +
  "gQD6ANEBAAUQrAAYABhYL/QACIwAAKOWgQF3ANEBAAUQrAAYABhYL/QACIwAAKOWgQH0ANEBAAUQrAAYABhYL/QACIwAAKOWgQJx" +
  "ANEBAAUQrAAYABhYL/QACIwAAA==";

function executable() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
      .filter(Boolean)
      .flatMap((root) => ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"].map((p) => path.join(root, p))),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge",
  ];
  const binary = candidates.find((p) => fs.existsSync(p));
  if (!binary) throw new Error("Install Chrome, Chromium or Edge, or set CHROME_PATH to its executable.");
  return binary;
}

async function waitFor(check, description) {
  const deadline = Date.now() + 15_000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(40);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

// DevTools speaks null-delimited JSON over inherited pipes. No debugging port,
// browser extensions, existing profiles or third-party libraries are needed.
async function launch(t) {
  const binary = executable();
  const temp = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, "cinefable-browser-"));
  const child = spawn(binary, [
    "--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    `--user-data-dir=${dir}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true });
  const pending = new Map();
  const sessions = new Map();
  let id = 0, buffer = "", stderr = "", closed = false;
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-1000)));
  const abort = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.on("error", abort);
  child.stdio[3].on("error", abort);
  child.stdio[4].on("error", abort);
  child.stdio[4].setEncoding("utf8").on("data", (chunk) => {
    const frames = (buffer + chunk).split("\0");
    buffer = frames.pop();
    for (const frame of frames) {
      const msg = JSON.parse(frame);
      if (!msg.id) {
        sessions.get(msg.sessionId)?.(msg);
        continue;
      }
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (!waiter) continue;
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${msg.error.message}`));
      else waiter.resolve(msg.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error(`Chrome exited: ${stderr}`));
    const current = ++id;
    const timer = setTimeout(() => {
      pending.delete(current);
      reject(new Error(`No Chrome response for ${method}: ${stderr}`));
    }, 20_000);
    pending.set(current, {
      method,
      resolve(value) { clearTimeout(timer); resolve(value); },
      reject(error) { clearTimeout(timer); reject(error); },
    });
    child.stdio[3].write(JSON.stringify({ id: current, method, params, sessionId }) + "\0");
  });
  const exited = once(child, "close").catch(() => {}).then(() => {
    closed = true;
    abort(new Error(`Chrome exited: ${stderr}`));
  });
  t.after(async () => {
    const force = setTimeout(() => child.kill(), 3000);
    if (!closed) await send("Browser.close").catch(() => {});
    await exited;
    clearTimeout(force);
    if (path.dirname(dir) !== temp || fs.realpathSync(dir) !== dir) throw new Error("Unexpected browser profile path");
    fs.rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 150 });
  });
  const { product } = await send("Browser.getVersion");
  t.diagnostic(product);
  return { send, sessions, dir };
}

async function context(t, browser, appUrl) {
  const { browserContextId } = await browser.send("Target.createBrowserContext");
  const errors = [];
  const downloads = fs.mkdtempSync(path.join(browser.dir, "downloads-"));
  t.after(async () => {
    await browser.send("Target.disposeBrowserContext", { browserContextId });
    if (errors.length) throw new Error(errors.join("\n"));
  });
  await browser.send("Browser.setDownloadBehavior", { behavior: "allow", browserContextId, downloadPath: downloads });
  const fixture = { offline: false, missingVideo: false, requests: 0 };
  async function page(setup = "") {
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params) => browser.send(method, params, sessionId);
    const evaluate = async (expression) => {
      const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const png = await evaluate(`(() => {
      const c = document.createElement('canvas');
      c.width = 640; c.height = 360;
      c.getContext('2d').fillRect(0, 0, 640, 360);
      return c.toDataURL().split(',')[1];
    })()`);
    browser.sessions.set(sessionId, ({ method, params: p }) => {
      if (method === "Runtime.exceptionThrown") errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
      if (method === "Log.entryAdded" && p.entry.source === "security") errors.push(p.entry.text);
      if (method !== "Fetch.requestPaused") return;
      const url = new URL(p.request.url);
      if (url.hostname !== "v3.fal.media") errors.push(`Unexpected external request: ${url.origin}`);
      fixture.requests++;
      const video = url.pathname.endsWith(".webm");
      const unavailable = fixture.offline || (video && fixture.missingVideo);
      send("Fetch.fulfillRequest", {
        requestId: p.requestId,
        responseCode: unavailable ? 404 : 200,
        responseHeaders: [
          { name: "Content-Type", value: video ? "video/webm" : "image/png" },
          { name: "Access-Control-Allow-Origin", value: "*" },
        ],
        body: unavailable ? "" : video ? WEBM : png,
      }).catch((error) => errors.push(error.message));
    });
    t.after(() => browser.sessions.delete(sessionId));
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Page.enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
    // Accelerate the app's queue and still timers. Keep short UI timers intact.
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const timer = window.setTimeout;
        window.setTimeout = (fn, ms, ...args) => timer(fn, [2500, 3000, 5000, 10000, 20000].includes(ms) ? 200 : ms, ...args);
        ${setup}
      })()`,
    });
    const wait = async (expr) => {
      try {
        return await waitFor(() => evaluate(expr), expr);
      } catch (error) {
        const status = await evaluate(`Array.from(document.querySelectorAll(
          '#img-error, #vid-error, #storage-warning, #backup-status, #key-status, #toast, .placeholder-text'
        )).filter(el => !el.hidden).map(el => el.textContent.trim()).filter(Boolean).join(' | ')`).catch(() => "");
        throw new Error(`${error.message}\n${status}`, { cause: error });
      }
    };
    const navigate = async () => {
      const loaded = new Promise((resolve) => {
        const handler = browser.sessions.get(sessionId);
        browser.sessions.set(sessionId, (msg) => {
          handler(msg);
          if (msg.method === "Page.loadEventFired") {
            browser.sessions.set(sessionId, handler);
            resolve();
          }
        });
      });
      await send("Page.navigate", { url: appUrl });
      await Promise.race([loaded, sleep(15000, null, { ref: false })]);
      await wait("document.readyState === 'complete' && !!document.getElementById('img-generate')");
    };
    await navigate();
    return {
      evaluate, wait, send, png, reload: navigate,
      click: (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`),
      fill: (selector, value) => evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        for (const name of ['input', 'change']) el.dispatchEvent(new Event(name, { bubbles: true }));
      })()`),
      upload: async (selector, file) => {
        const { result } = await send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})` });
        await send("DOM.setFileInputFiles", { files: [file], objectId: result.objectId });
      },
      ready: () => wait("document.querySelector('#key-status').textContent && !document.querySelector('.layout').inert && !!document.querySelector('#img-generate:not(:disabled)')"),
    };
  }
  return { page, downloads, fixture, dir: browser.dir };
}

module.exports = { launch, context, waitFor };
