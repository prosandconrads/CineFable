# CineFable

A two-mode fal.ai playground:

- **🍌 Image** — text-to-image with [Nano Banana Pro](https://fal.ai/models/fal-ai/nano-banana-pro) (`fal-ai/nano-banana-pro`); add reference images to automatically switch to the edit endpoint (`fal-ai/nano-banana-pro/edit`).
- **🐴 Video** — image-to-video with [Happy Horse 1.0](https://fal.ai/models/alibaba/happy-horse/image-to-video) (`alibaba/happy-horse/image-to-video`), with native audio and lip-sync.

Left panel: inputs and parameters. Right panel: a gallery showing every generation at its native aspect ratio (persisted in `localStorage`). Click 🐴 on any generated image to send it straight to video mode as the first frame, or drag gallery images onto the reference / first-frame slots.

Bottom panel: a Story panel — drag images from the gallery into the strip to build an ordered shot list, drag shots to reorder (numbers update automatically), and gallery images used in the story get a 🎬 badge with their shot number.

## Run

No dependencies — just Node 18+.

```sh
FAL_KEY=your-fal-key node server.js
```

Then open http://localhost:3000.

You can also put `FAL_KEY=...` in a `.env` file next to `server.js`, or paste a key into the ⚙ API key panel in the app (stored in your browser, sent only to your local server).

The server proxies requests to fal's queue API so your key never ships to the page, and only allows the two model endpoints above.
