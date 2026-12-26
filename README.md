# CineFable

A two-mode fal.ai playground:

- **🍌 Image** — text-to-image with [Nano Banana Pro](https://fal.ai/models/fal-ai/nano-banana-pro) (`fal-ai/nano-banana-pro`); add reference images to automatically switch to the edit endpoint (`fal-ai/nano-banana-pro/edit`).
- **🐴 Video** — image-to-video with [Happy Horse 1.0](https://fal.ai/models/alibaba/happy-horse/image-to-video) (`alibaba/happy-horse/image-to-video`), with native audio and lip-sync.

Use the left panel to choose settings. The estimate beside Generate updates with the image count, resolution or video duration. It uses fal's published USD list prices, checked December 25, 2026. [Nano Banana Pro](https://fal.ai/models/fal-ai/nano-banana-pro/api) and [edits](https://fal.ai/models/fal-ai/nano-banana-pro/edit/api) cost $0.15 per image at 1K or 2K and $0.30 at 4K. [Happy Horse](https://fal.ai/models/alibaba/happy-horse/image-to-video/api) costs $0.14 per second at 720p or $0.28 at 1080p. Estimates are static and may differ from your fal bill.

Wait for file preparation to finish before using Generate or Ctrl/Cmd+Enter. A failed reference upload requires you to re-add the image or confirm which references to keep. Video first frames must be at least 300 px on both sides, have an aspect ratio between 1:2.5 and 2.5:1 and be no larger than 10 MB. Use **Center crop to fit** to preview a compatible crop before submitting.

**Centre:** a gallery showing every generation at its native aspect ratio. Each card has buttons to animate the image (🐴), use it as a reference (🍌), add it to the story (🎬), put its prompt and settings back into the form (↺), download it (⬇) and remove it (🗑). Dragging a card onto the reference slot, the first-frame slot or the story does the same thing.

**Right panel:** the story — an ordered shot list.

- Add images with 🎬 or by dragging; reorder by dragging or with the ↑ ↓ buttons.
- 🐴 on a shot sends its image to video mode. The finished video attaches to that shot. Choose **Attach** on a video card to pick a shot by keyboard or touch, or drag a video onto a shot.
- **▶ Play** plays the story in order: shots with a video play it, shots without one hold their image for three seconds.

## What is saved, and where

The app migrates older galleries and stories from localStorage into IndexedDB on the same browser and origin. Each accepted job has its own record. Tabs share updates, and the 200-card limit applies only to completed outputs. Running or stalled jobs stay recoverable. Unreadable results and missing requests can be retried with the original account. A confirmed cancellation removes a job. [A cancellation request for a running job](https://fal.ai/docs/documentation/model-apis/inference/queue#cancel-a-request) may still produce a billable result, so the app keeps polling.

Reloading resumes jobs once fal has returned a request ID. If the connection breaks during submission, check fal's history before submitting again. [Queue results](https://fal.ai/docs/api-reference/inference-api/queue/result) normally remain available for one hour, or six minutes for responses of 10 KB or more. Payload storage can extend this period. [Media retention](https://fal.ai/docs/documentation/model-apis/media-expiration) is separate.

The app automatically copies supported generated files from fal.media into this browser's IndexedDB. These local copies support playback and downloads even if the remote file later disappears. Removing the last gallery, reference or story link to a file makes its copy eligible for cleanup. A remote URL used as model input must still be reachable by fal. If it expires, download the local copy and select it as an upload.

- **Save all (.zip)** requests one ZIP of the current gallery view.
- **Export project** packages available media, prompts, settings and shot order. Extract the ZIP and open `story.html` to play a story offline. `project.json` describes the files and identifies missing media. Exports omit credentials, remote URLs, unfinished jobs and the contents of user uploads.
- Local copies have a 128 MiB per-file limit. Each ZIP is limited to 512 MiB. Project exports prioritize shots. Check the reported omissions and your browser's downloads before deleting anything.
- **Retry saving** retries failed copies and project writes. If changes are unsaved, keep the tab open while freeing space or exporting. Browser storage can be cleared or evicted. Keep an external export for important projects.

Uploads are prepared in the browser. Small PNG, JPEG and WebP files pass through. Other images are converted to JPEG and scaled to a maximum long edge of 2048 px. Uploaded images go to fal for generation and are excluded from persistent project data. The app asks for the upload again when reusing those settings.

## Run locally

No dependencies — just Node 20+.

```sh
node server.js
```

Then open http://localhost:3000.

You can also put `FAL_KEY=...` in a `.env` file next to `server.js`, or paste a key into the ⚙ API key panel in the app.

By default the server listens on `127.0.0.1` only. HTTP on localhost continues to work. To serve another device, configure HTTPS with a certificate trusted by the device and issued for the hostname used in the browser. For example, set these variables in a private `.env` file with paths to your own PEM files outside the repository.

```dotenv
HOST=0.0.0.0
PORT=3000
TLS_CERT_FILE=C:/certificates/cinefable.crt
TLS_KEY_FILE=C:/certificates/cinefable.key
```

Use `https://<certificate-hostname>:3000` on the other device. Restrict the server to your intended network. If you share a `FAL_KEY`, also set a strong `APP_PASSWORD` as described below. Startup refuses network HTTP and partial TLS settings. Vercel manages HTTPS separately. Browser data is isolated by scheme, host and port, so export important projects before changing the address.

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
npm run test:browser
```

On Windows, `npm.cmd` also works when PowerShell disables npm scripts. The Node suite covers API handling, local HTTPS, project changes and ZIP contents. The certificate test uses OpenSSL if installed. The browser suite runs with isolated profiles, a mock queue and local media fixtures. It needs Chrome or Edge. Set `CHROME_PATH` to the browser executable if auto-detection fails. Neither suite needs a fal account.
