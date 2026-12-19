# CineFable

A two-mode fal.ai playground:

- **🍌 Image** — text-to-image with [Nano Banana Pro](https://fal.ai/models/fal-ai/nano-banana-pro) (`fal-ai/nano-banana-pro`); add reference images to automatically switch to the edit endpoint (`fal-ai/nano-banana-pro/edit`).
- **🐴 Video** — image-to-video with [Happy Horse 1.0](https://fal.ai/models/alibaba/happy-horse/image-to-video) (`alibaba/happy-horse/image-to-video`), with native audio and lip-sync.

**Left panel:** inputs and parameters.

**Centre:** a gallery showing every generation at its native aspect ratio. Each card has buttons to animate the image (🐴), use it as a reference (🍌), add it to the story (🎬), put its prompt and settings back into the form (↺), download it (⬇) and remove it (🗑). Dragging a card onto the reference slot, the first-frame slot or the story does the same thing.

**Right panel:** the story — an ordered shot list.

- Add images with 🎬 or by dragging; reorder by dragging or with the ↑ ↓ buttons.
- 🐴 on a shot sends its image to video mode; the finished video is attached to that shot. You can also drag a video from the gallery onto a shot.
- **▶ Play** plays the story in order: shots with a video play it, shots without one hold their image for three seconds.

## What is saved, and where

- The gallery, the story and your settings live in this browser's `localStorage`. Jobs that are still generating are saved too, so reloading the page picks them back up. (fal only keeps a finished result for about an hour, so a job left for longer than that cannot be recovered.)
- The images and videos themselves stay on fal's servers; the gallery only stores links. fal can delete those files, and a card whose file is gone says so. Use **⬇ Save all** to keep local copies.
- Uploaded reference and first-frame images are not stored anywhere by the app. Large ones are scaled down in the browser (longest side 2048 px, JPEG) before being sent.

## Run locally

No dependencies — just Node 20+.

```sh
FAL_KEY=your-fal-key node server.js
```

Then open http://localhost:3000.

You can also put `FAL_KEY=...` in a `.env` file next to `server.js`, or paste a key into the ⚙ API key panel in the app.

The server listens on `127.0.0.1` only, so the key in your `.env` is not offered to other machines on your network. To expose it deliberately, set `HOST=0.0.0.0` **and** an `APP_PASSWORD` (see below) — without a password the server refuses to use `FAL_KEY` for network visitors.

## Deploy to Vercel

The static UI lives in `public/` and the API routes in `api/` are Vercel serverless functions, so the app deploys with zero build step:

```sh
vercel deploy
```

Choose how visitors reach fal:

| Project environment variables | Who pays | What visitors do |
| --- | --- | --- |
| none | each visitor | paste their own fal.ai key into ⚙ API key |
| `FAL_KEY` + `APP_PASSWORD` | you | enter the password once; their own key still works if they prefer |
| `FAL_KEY` only | nobody | the shared key is **not used** — see below |

A `FAL_KEY` with no `APP_PASSWORD` would let anyone on the internet spend your fal credits, so the server ignores the key in that case and the app asks visitors for their own. `APP_PASSWORD` must be at least 12 characters; use a long random phrase, because it is the only thing between the public and your fal account.

Note: Vercel limits request bodies to ~4.5 MB. Uploads are shrunk to fit, and the app tells you before sending if a set of reference images is still too large.

## Security notes

- **Keys.** The server's `FAL_KEY` never reaches the browser. A visitor's own key is kept in the browser — for the current tab by default, or on the device if they tick "Remember" — and is sent only to this app's server in the `x-fal-key` header.
- **Password sign-in.** A correct `APP_PASSWORD` sets a signed, `HttpOnly`, `SameSite=Strict` session cookie valid for 7 days; the password itself is never stored in the browser. Changing `APP_PASSWORD` or `FAL_KEY` signs everyone out. Wrong guesses are rate limited per address.
- **Limits on the shared key.** Requests are restricted to the three model endpoints above, every input field is validated against an allow-list, and generations on the shared key are rate limited per address. These limits are held in memory, so on serverless hosting they slow abuse down rather than strictly capping it — set a spending limit in your fal dashboard as well.
- **Cross-site requests** to the API are refused, and the local server ignores requests addressed to any hostname other than `localhost`.
- **The page** is served with a strict Content-Security-Policy (no inline scripts, no third-party scripts) and builds all of its markup with DOM APIs.

## Tests

```sh
npm test
```

Covers the API routes, key and password handling, input validation and the local server, using Node's built-in test runner with fal mocked out.
