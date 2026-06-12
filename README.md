# CineFable

A two-mode fal.ai playground:

- **🍌 Image** — text-to-image with [Nano Banana Pro](https://fal.ai/models/fal-ai/nano-banana-pro) (`fal-ai/nano-banana-pro`); add reference images to automatically switch to the edit endpoint (`fal-ai/nano-banana-pro/edit`).
- **🐴 Video** — image-to-video with [Happy Horse 1.0](https://fal.ai/models/alibaba/happy-horse/image-to-video) (`alibaba/happy-horse/image-to-video`), with native audio and lip-sync.

Left panel: inputs and parameters. Right panel: a gallery showing every generation at its native aspect ratio (persisted in `localStorage`). Click 🐴 on any generated image to send it straight to video mode as the first frame, or drag gallery images onto the reference / first-frame slots.

Bottom panel: a Story panel — drag images from the gallery into the strip to build an ordered shot list, drag shots to reorder (numbers update automatically), and gallery images used in the story get a 🎬 badge with their shot number.

## Run locally

No dependencies — just Node 18+.

```sh
FAL_KEY=your-fal-key node server.js
```

Then open http://localhost:3000.

You can also put `FAL_KEY=...` in a `.env` file next to `server.js`, or paste a key into the ⚙ API key panel in the app (stored in your browser, sent only to your server).

The server proxies requests to fal's queue API so your key never ships to the page, and only allows the two model endpoints above.

## Deploy to Vercel

The static UI lives in `public/` and the API routes in `api/` are Vercel serverless functions, so the app deploys with zero build step:

```sh
vercel deploy
```

Set a `FAL_KEY` environment variable on the Vercel project (Settings → Environment Variables) to share one key server-side, or skip it and let each visitor paste their own key into the ⚙ API key panel (stored in their browser, sent per-request via the `x-fal-key` header).

Note: Vercel limits request bodies to ~4.5 MB, so very large uploaded reference / first-frame images can fail on the hosted version (they're sent as data URIs). Resize big images before uploading.
