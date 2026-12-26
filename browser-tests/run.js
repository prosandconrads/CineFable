"use strict";

// Run with `node browser-tests/run.js`. Each case gets an isolated browser
// context. Neither the user's keys nor a network connection are required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { launch, context, waitFor } = require("./browser.js");
const { startQueue } = require("./queue.js");

const pending = `document.querySelectorAll('#gallery .card.pending').length`;
const finished = `document.querySelectorAll('#gallery .card.done').length`;
const imgReady = `document.querySelector('#gallery .card.done img')?.naturalWidth === 640`;
const vidReady = `document.querySelector('#gallery .card.done video')?.videoWidth > 0`;
const addShot = '#gallery [aria-label="Add to the story"]';
const isVisible = (sel) => `document.querySelector(${JSON.stringify(sel)})?.getClientRects().length > 0`;

async function generate(p, prompt) {
  await p.fill("#img-prompt", prompt);
  await p.wait("!document.querySelector('.layout').inert && !!document.querySelector('#img-generate:not(:disabled)')");
  await p.click("#img-generate");
}

// Parse the standard central directory to check actual files, independent of
// compression method, successful toast, download filenames or timing.
function archiveEntries(file) {
  const data = fs.readFileSync(file);
  const end = data.lastIndexOf(Buffer.from("PK\x05\x06"));
  assert.ok(end > 0, "complete ZIP end record");
  const entries = [];
  let offset = data.readUInt32LE(end + 16);
  for (let n = data.readUInt16LE(end + 10); n > 0; n--) {
    assert.equal(data.readUInt32LE(offset), 0x02014b50);
    assert.ok(data.readUInt32LE(offset + 24) > 0, "nonempty entry");
    const len = data.readUInt16LE(offset + 28);
    const name = data.toString("utf8", offset + 46, offset + 46 + len);
    assert.doesNotMatch(name, /(^\/|\\|\.\.)/);
    entries.push(name);
    offset += 46 + len + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return entries;
}

test("CineFable browser workflows", async (t) => {
  const queue = await startQueue();
  t.after(() => queue.close());
  const browser = await launch(t);
  const { jobs } = queue;
  const check = (name, fn, { setup, password = null, restored } = {}) => t.test(name, async (s) => {
    queue.config.appPassword = password;
    jobs.length = 0;
    if (restored) jobs.push(restored);
    const ctx = await context(s, browser, queue.url);
    const p = await ctx.page(setup);
    if (!password && !setup) await p.ready();
    await fn(p, ctx);
  });

  await check("double shortcut submits once, amount and image settings update", async (p) => {
    await p.ready();
    const price = await p.evaluate("document.querySelector('#img-cost').textContent");
    await p.fill("#img-num", "2");
    await p.wait(`document.querySelector('#img-cost').textContent !== ${JSON.stringify(price)}`);
    await p.fill("#img-prompt", "shortcut");
    await p.fill("#img-seed", "77");
    await p.evaluate(`(() => {
      const field = document.querySelector('#img-prompt');
      for (let i = 0; i < 2; i++) {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      }
    })()`);
    await p.wait("window.submitCount > 0");
    assert.equal(await p.evaluate("window.submitCount"), 1);
    await p.evaluate("window.releaseSubmit()");
    await p.wait(`${finished} === 2`);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].input.seed, 77);
    assert.equal(jobs[0].input.num_images, 2);
  }, { setup: `
    const original = window.fetch.bind(window);
    const gate = new Promise(resolve => window.releaseSubmit = resolve);
    window.submitCount = 0;
    window.fetch = async (url, ...args) => {
      if (url === '/api/submit') { window.submitCount++; await gate; }
      return original(url, ...args);
    };` });

  await check("a delayed config cannot start an ID-less poll or lose a new job", async (p) => {
    await p.wait("window.configStarted && !document.querySelector('.layout').inert");
    await p.fill("#img-prompt", "start up");
    await p.click("#img-generate");
    await p.evaluate("window.releaseConfig()");
    await p.wait("document.querySelector('#key-status').textContent.length > 0");
    if (!(await p.evaluate("window.submitted"))) await generate(p, "start up");
    await p.wait("window.submitted");
    await p.evaluate("window.releaseSubmit()");
    await p.wait(imgReady);
    assert.equal(await p.evaluate("window.invalidPoll"), false);
    assert.equal(jobs.length, 1);
  }, { setup: `
    const original = window.fetch.bind(window);
    const config = new Promise(resolve => window.releaseConfig = resolve);
    const submit = new Promise(resolve => window.releaseSubmit = resolve);
    window.invalidPoll = false;
    window.fetch = async (url, options) => {
      if (url === '/api/config') { window.configStarted = true; await config; }
      if (url === '/api/submit') { window.submitted = true; await submit; }
      if (url === '/api/poll' && !JSON.parse(options.body).requestId) window.invalidPoll = true;
      return original(url, options);
    };` });

  await check("a reference being prepared cannot turn an edit into a text-only job", async (p) => {
    await p.fill("#img-prompt", "prepare reference");
    await p.evaluate(`(async () => {
      const decode = window.createImageBitmap.bind(window);
      const gate = new Promise(resolve => window.decodeNow = resolve);
      window.createImageBitmap = async (...args) => {
        window.decoding = true;
        await gate;
        return decode(...args);
      };
      const canvas = document.createElement('canvas');
      canvas.width = 2300; canvas.height = 700;
      const ctx = canvas.getContext('2d');
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i += 65536)
        crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
      ctx.putImageData(pixels, 0, 0);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'large.png', { type: blob.type }));
      const input = document.querySelector('#img-ref-input');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await p.wait("window.decoding");
    await p.click("#img-generate");
    await p.evaluate(`document.querySelector('#form-image').requestSubmit()`);
    assert.equal(await p.evaluate(pending), 0);
    await p.evaluate("window.decodeNow()");
    await p.wait(`document.querySelector('#img-refs img')?.naturalWidth > 0`);
    assert.equal(jobs.length, 0);
    await generate(p, "prepare reference");
    await p.wait(imgReady);
    assert.equal(jobs[0].endpoint, "fal-ai/nano-banana-pro/edit");
    assert.match(jobs[0].input.image_urls[0], /^data:image\/jpeg;base64,/);
    assert.ok(jobs[0].input.image_urls[0].length < 1_700_000);
  });

  await check("queued cancel removes the job, running cancel keeps and recovers the result", async (p) => {
    await generate(p, "[queued]");
    await p.wait(`${pending} && ${isVisible(".card.pending .actions button")}`);
    await p.click(".card.pending .actions button");
    await p.wait(`${pending} === 0`);
    assert.ok(jobs[0].cancelled);
    await generate(p, "[hold] running");
    await waitFor(() => jobs[1]?.polls, "running job");
    await p.click(".card.pending .actions button");
    await waitFor(() => jobs[1].cancelled, "running cancellation request");
    await p.wait(`/cancel/i.test(document.querySelector('.card.pending .placeholder-text')?.textContent)`);
    await p.reload();
    await p.wait(`${pending} === 1`);
    jobs[1].release = true;
    await p.wait(imgReady);
    assert.equal(jobs.length, 2);
  });

  await check("transient status and HTML result errors retry, validation errors stay readable", async (p) => {
    await generate(p, "[retry] [html]");
    await p.wait(imgReady);
    assert.ok(jobs[0].htmlSent);
    assert.equal(jobs.length, 1);
    await generate(p, "[failed]");
    await p.wait(`document.querySelector('.card.error')?.textContent.includes("Invalid sample prompt")`);
  });

  await check("a second tab's results do not erase pending jobs on reload", async (a, ctx) => {
    const b = await ctx.page();
    await b.ready();
    await generate(a, "[hold] first tab");
    await waitFor(() => jobs[0]?.polls, "first job");
    await generate(b, "other tab");
    await b.wait(imgReady);
    await a.reload();
    await a.wait(`${pending} === 1 && ${finished} === 1`);
    jobs[0].release = true;
    await a.wait(`${finished} === 2`);
    await a.reload();
    await a.wait(`${finished} === 2 && ${pending} === 0`);
    assert.equal(jobs.length, 2);
  });

  await check("legacy migration retains an old active job beyond the completed gallery limit", async (p) => {
    await p.ready();
    await p.wait(`${pending} === 1 && ${finished} === 200 && ${isVisible(".shot")}`);
    assert.ok(await p.evaluate(`!localStorage.getItem('cinefable-gallery') && !localStorage.getItem('cinefable-story')`));
    await p.reload();
    await p.wait(`${pending} === 1 && ${finished} === 200 && ${isVisible(".shot")}`);
    jobs[0].release = true;
    await p.wait(`${pending} === 0 && ${finished} === 200 && document.querySelector('#gallery').textContent.includes('legacy job')`);
    assert.equal(jobs.length, 1);
  }, {
    restored: { id: "old-request-0001", polls: 0, input: { prompt: "[hold] legacy job" } },
    setup: `
      if (!sessionStorage.getItem("seeded")) {
        sessionStorage.setItem("seeded", "yes");
        const url = "https://v3.fal.media/files/old.png";
        const cards = Array.from({ length: 201 }, (_, i) => ({
          id: "completed-" + i, kind: "image", status: "done", url, ts: i + 10, prompt: "photo " + i
        }));
        cards.push({
          id: "old-pending", kind: "image", status: "pending", ts: 1,
          endpoint: "fal-ai/nano-banana-pro", requestId: "old-request-0001", prompt: "legacy job"
        });
        localStorage.setItem("cinefable-gallery", JSON.stringify(cards));
        localStorage.setItem("cinefable-story", JSON.stringify([{ id: "legacy-shot", url }]));
      }`,
  });

  await check("uploaded video settings clear the previous shot, clips can be attached and played", async (p, ctx) => {
    await generate(p, "shot one");
    await p.wait(imgReady);
    await p.click(addShot);
    await p.click("#tab-video");
    const file = path.join(ctx.dir, "frame.png");
    fs.writeFileSync(file, Buffer.from(p.png, "base64"));
    await p.upload("#vid-source-input", file);
    await p.wait(`${isVisible("#vid-source-img")} && !document.querySelector('#vid-generate').disabled`);
    await p.fill("#vid-prompt", "clip from upload");
    await p.click("#vid-generate");
    await p.wait(vidReady);
    assert.match(jobs[1].input.image_url, /^data:image\//);
    await p.click('[aria-label="Animate shot 1"]');
    await p.wait(isVisible("#vid-shot-note"));
    await p.click('#gallery [aria-label="Reuse these settings"]');
    assert.ok(await p.evaluate(`document.querySelector('#vid-source-filled').hidden && document.querySelector('#vid-shot-note').hidden`));
    await p.click("#vid-generate");
    assert.equal(await p.evaluate(pending), 0);
    await p.click('[aria-label="Attach to shot"]');
    await p.wait(isVisible("#attach-dialog"));
    await p.evaluate(`document.querySelector('#attach-shot').selectedIndex = 0`);
    await p.click("#attach-confirm");
    await p.wait(isVisible(".shot-video"));
    await p.click("#story-play");
    await p.wait(`document.querySelector('#player-video').currentTime > 0`);
    await p.wait(`document.querySelector('#player-toggle').getAttribute('aria-label') === 'Replay'`);
    await p.click("#player-close");
    assert.equal(jobs.length, 2);
  });

  await check("video dimensions and cost are checked before generation", async (p, ctx) => {
    await p.click("#tab-video");
    const price = await p.evaluate("document.querySelector('#vid-cost').textContent");
    await p.fill("#vid-duration", "12");
    await p.wait(`document.querySelector('#vid-cost').textContent !== ${JSON.stringify(price)}`);
    const upload = async (width, height) => {
      const png = await p.evaluate(`(() => {
        const canvas = document.createElement('canvas');
        canvas.width = ${width}; canvas.height = ${height};
        return canvas.toDataURL().split(',')[1];
      })()`);
      const file = path.join(ctx.dir, `frame-${width}.png`);
      fs.writeFileSync(file, Buffer.from(png, "base64"));
      await p.upload("#vid-source-input", file);
    };
    await upload(160, 160);
    await p.wait(`${isVisible("#vid-error")} && document.querySelector('#vid-error').textContent.includes('300')`);
    await p.click("#vid-generate");
    assert.equal(await p.evaluate(pending), 0);
    await p.click("#vid-source-remove");
    await upload(1600, 400);
    await p.wait(isVisible("#vid-crop"));
    await p.click("#vid-crop");
    await p.wait(`document.querySelector('#vid-source-img').naturalWidth === 1000 && !document.querySelector('#vid-generate').disabled`);
    assert.equal(jobs.length, 0);
  });

  await check("paused playback stays paused if a clip is missing", async (p, ctx) => {
    await p.fill("#img-num", "2");
    await generate(p, "story pause");
    await p.wait(`${finished} === 2 && ${imgReady}`);
    await p.click(addShot);
    await p.click('#gallery .card:nth-child(2) [aria-label="Add to the story"]');
    await p.wait(`document.querySelectorAll('.shot').length === 2`);
    await p.click('[aria-label="Animate shot 1"]');
    await p.wait(`!document.querySelector('#vid-generate').disabled`);
    ctx.fixture.missingVideo = true;
    await p.click("#vid-generate");
    await p.wait(isVisible(".shot-video"));
    await p.evaluate(`(() => {
      document.querySelector('#story-play').click();
      document.querySelector('#player-toggle').click();
    })()`);
    await p.wait(`${isVisible("#player-image")} && document.querySelector('#player-image').naturalWidth > 0`);
    // More than twice the accelerated still duration.
    await p.evaluate("new Promise(resolve => setTimeout(resolve, 550))");
    assert.match(await p.evaluate("document.querySelector('#player-caption').textContent"), /Shot 1 of 2/);
    assert.equal(await p.evaluate("document.querySelector('#player-toggle').getAttribute('aria-label')"), "Play");
    await p.click("#player-toggle");
    await p.wait(`document.querySelector('#player-caption').textContent.includes('Shot 2 of 2')`);
    await p.click("#player-close");
  });

  await check("local media survives a missing CDN file and downloads as two complete ZIPs", async (p, ctx) => {
    await p.fill("#img-num", "2");
    await generate(p, "save these");
    await p.wait(`${finished} === 2 && ${imgReady}`);
    await p.click(addShot);
    await p.wait(`/backed up/i.test(document.querySelector('#backup-status').textContent)`);
    ctx.fixture.offline = true;
    await p.reload();
    await p.wait(`${finished} === 2 && ${imgReady} && ${isVisible(".shot")}`);
    const files = () => fs.readdirSync(ctx.downloads).filter((name) => name.endsWith(".zip"));
    await p.click("#download-all");
    await waitFor(() => files().length === 1, "single gallery ZIP");
    const [galleryFile] = files();
    assert.equal(archiveEntries(path.join(ctx.downloads, galleryFile)).filter((name) => name.endsWith(".png")).length, 2);
    await p.click("#export-project");
    await waitFor(() => files().length === 2, "project ZIP");
    const entries = archiveEntries(path.join(ctx.downloads, files().find((name) => name !== galleryFile)));
    assert.ok(entries.includes("project.json"));
    assert.ok(entries.includes("story.html"));
    assert.equal(entries.filter((name) => name.startsWith("media/") && name.endsWith(".png")).length, 2);
  });

  await check("failed storage writes are visible and recoverable", async (p) => {
    await generate(p, "story edit");
    await p.wait(imgReady);
    await p.evaluate(`(() => {
      const write = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === 'state') throw new DOMException('Storage full', 'QuotaExceededError');
        return write.apply(this, args);
      };
      window.restoreStorage = () => IDBObjectStore.prototype.put = write;
    })()`);
    await p.click(addShot);
    await p.wait(`${isVisible("#storage-warning")} && ${isVisible("#backup-retry")}`);
    await p.evaluate("window.restoreStorage()");
    await p.click("#backup-retry");
    await p.wait(`!(${isVisible("#storage-warning")})`);
    await p.reload();
    await p.wait(isVisible(".shot"));
  });

  await check("locking in another tab restores the sign-in form on the next request", async (a, ctx) => {
    await a.ready();
    await a.wait(isVisible("#unlock-form"));
    await a.fill("#app-password", "local fixture password");
    await a.click("#unlock-form button");
    await a.wait(`/Unlocked/.test(document.querySelector('#key-status').textContent)`);
    const b = await ctx.page();
    await b.wait(`/Unlocked/.test(document.querySelector('#key-status').textContent)`);
    await b.click("#lock-btn");
    await b.wait(`/Enter the access/.test(document.querySelector('#key-status').textContent)`);
    await a.send("Page.bringToFront");
    await generate(a, "after lock");
    await a.wait(isVisible("#unlock-form"));
    assert.doesNotMatch(await a.evaluate("document.querySelector('#key-status').textContent"), /Unlocked/);
    assert.equal(jobs.length, 0);
  }, { password: "local fixture password" });

  await check("blocked downloads are described as requests and never reported as saved", async (p, ctx) => {
    await p.fill("#img-num", "2");
    await generate(p, "blocked downloads");
    await p.wait(`${finished} === 2 && ${imgReady}`);
    await p.evaluate(`(() => {
      window.downloadClicks = 0;
      document.addEventListener('click', (event) => {
        if (event.target.matches('a[download]')) {
          event.preventDefault();
          window.downloadClicks++;
        }
      });
    })()`);
    await p.click("#download-all");
    await p.wait("document.querySelector('#toast').textContent.includes('ZIP download requested')");
    assert.equal(await p.evaluate("window.downloadClicks"), 1);
    assert.doesNotMatch(await p.evaluate("document.querySelector('#toast').textContent"), /saved/i);
    assert.deepEqual(fs.readdirSync(ctx.downloads), []);
  });

  await check("failed uploads require an explicit choice before a text-only job", async (p, ctx) => {
    const file = path.join(ctx.dir, "broken.png");
    fs.writeFileSync(file, "not an image");
    await p.upload("#img-ref-input", file);
    await p.wait(isVisible("#img-accept"));
    await p.fill("#img-prompt", "incomplete edit");
    await p.evaluate("document.querySelector('#form-image').requestSubmit()");
    assert.equal(await p.evaluate(pending), 0);
    await p.click("#img-accept");
    await generate(p, "confirmed text generation");
    await p.wait(imgReady);
    assert.deepEqual(jobs.map((job) => job.input.prompt), ["confirmed text generation"]);
  });

  await check("stored prompts are plain text, external drags are ignored and phone controls fit", async (p) => {
    await p.ready();
    await p.wait(imgReady);
    assert.equal(await p.evaluate(finished), 1);
    assert.match(await p.evaluate("document.querySelector('.card .prompt').textContent"), /<img/);
    assert.equal(await p.evaluate("document.querySelectorAll('[onerror]').length"), 0);
    await p.evaluate(`(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('application/x-cinefable', JSON.stringify({ url: 'https://outside.example/file.png' }));
      document.querySelector('#story-strip').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }));
    })()`);
    assert.equal(await p.evaluate("document.querySelectorAll('.shot').length"), 0);
    await p.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
    assert.equal(await p.evaluate(`['#img-generate','#download-all','#export-project','.card'].every(selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
    })`), true);
  }, { setup: `
      localStorage.setItem('cinefable-gallery', JSON.stringify([
        {kind:'image', status:'done', url:'https://v3.fal.media/files/test.png', prompt:'<img src=x onerror="window.bad=true">'},
        {kind:'image', status:'done', url:'javascript:void(0)'},
      ]));` });

  assert.deepEqual(queue.errors, []);
});
