"use strict";

const { randomUUID } = require("node:crypto");
const { once } = require("node:events");

// Run the application's HTTP server unchanged. Only its outgoing fal transport
// is replaced, and an unexpected destination is always an error, never a fetch.
async function startQueue() {
  process.env.FAL_KEY = "browser-fixture-only";
  process.env.APP_PASSWORD = "";
  const { config } = require("../api/_lib.js");
  const { createServer } = require("../server.js");
  config.trustedLocal = true;
  const jobs = [];
  const errors = [];
  const json = (body, status = 200) => Response.json(body, { status });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    try {
      const { origin, pathname } = new URL(url);
      if (origin !== "https://queue.fal.run") throw new Error("Unexpected server destination");
      if (options.headers?.Authorization !== "Key browser-fixture-only") return json({ detail: "Invalid key" }, 401);
      if (options.method === "POST") {
        const input = JSON.parse(options.body);
        const job = { id: randomUUID(), endpoint: pathname.slice(1), input, polls: 0 };
        jobs.push(job);
        return json({ status: "IN_QUEUE", request_id: job.id });
      }
      const [, id, action] = /\/requests\/([\w-]+)(?:\/(status|cancel))?$/.exec(pathname) || [];
      const job = jobs.find((j) => j.id === id);
      if (!job) return json({ detail: "Unknown request" }, 404);
      const prompt = job.input.prompt || "";
      if (action === "cancel") {
        if (options.method !== "PUT") throw new Error("Wrong cancellation method");
        job.cancelled = true;
        if (prompt.includes("[queued]")) return json({ status: "OK" });
        return json({ status: "CANCELLATION_REQUESTED" }, 202);
      }
      if (action === "status") {
        job.polls++;
        if (prompt.includes("[queued]")) return json({ status: "IN_QUEUE", queue_position: 3 }, 202);
        if (prompt.includes("[retry]") && job.polls === 1) return new Response("Busy", { status: 503 });
        if (prompt.includes("[hold]") && !job.release) return json({ status: "IN_PROGRESS" }, 202);
        return json({ status: "COMPLETED" });
      }
      if (prompt.includes("[html]") && !job.htmlSent) {
        job.htmlSent = true;
        return new Response("<html>gateway timeout</html>", { status: 504 });
      }
      if (prompt.includes("[failed]")) return json({ detail: [{ msg: "Invalid sample prompt" }] }, 422);
      const base = "https://v3.fal.media/files/" + id;
      if (job.input.image_url) {
        return json({ video: { url: base + ".webm", content_type: "video/webm" }, seed: 123 });
      }
      return json({
        images: Array.from({ length: job.input.num_images || 1 }, (_, index) => ({
          url: base + "-" + index + ".png", content_type: "image/png", width: 640, height: 360,
        })),
      });
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
  const server = createServer({ loopbackOnly: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    jobs, errors, config,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      globalThis.fetch = realFetch;
    },
  };
}

module.exports = { startQueue };
