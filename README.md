# evision.app

Browser-based interactive desktop for [Evision](https://github.com/cocoa-xu/evision) (OpenCV 5.1.0), Erlang/OTP 29, Elixir 1.20, Livebook, Kino, and Pythonx, powered by [unkernel](https://github.com/pithings/unkernel) (aarch64 Linux on WebAssembly).

Live site: [https://evision.app](https://evision.app)

## Features

- Step-by-step `.livemd` computer vision notebooks with persistent BEAM state, KaTeX math rendering, and `imshow` desktop image windows.
- Full in-browser Livebook (`v0.19.12`) with preloaded `Evision`, `Nx`, `Kino` (including inline `Evision.Mat` image tabs), and `Pythonx` with bundled Python 3.13.5.
- 4 GiB sparse persistent OPFS system/workspace disk (`/workspace`, plus cached Mix, Hex, and Pythonx uv directories under `/data`).
- 8 GiB sparse persistent OPFS personal drive (`/home/user`, linked at `/workspace/my-files`) with a frosted-glass **Files** manager supporting drag-and-drop upload, download, and quick preview.
- Virtual and live V4L2 camera input (`/dev/video0`) supporting test scene, webcam, video file, and screen capture.
- WebGPU (Vulkan) and WebGL2 acceleration, multi-tab interactive Linux terminal, and Wisp outbound networking.
- Lazy HTTP Range EROFS streaming so unused runtime layers are not downloaded until opened.

## Contributing Tutorials

All built-in interactive tutorials live in `public/notebooks/` as standard Livebook `.livemd` files. You can preview a local `.livemd` draft live in the browser via **Open Local .livemd** in the Notebooks sidebar, edit any notebook directly on GitHub, or report tutorial issues. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## Local Development

```bash
npm install
npm run build
```

Place `debian.erofs`, `evision-opt.erofs`, and `livebook-opt.erofs` into `public/distros/` (gitignored), or pass `?images=https://images.evision.app/v1` in the browser URL.

Start the local Range and COOP/COEP-enabled static server:

```bash
npm run dev
```

Then open `http://localhost:8080`.

### URL Parameters

- `?images=<base-url>`: override the EROFS image base URL.
- `?wisp=<wss-url>`: use your own Wisp proxy server, or `?wisp=0` to boot offline.
- `?cpus=<1..16>`: override guest vCPU count for the session.

## Deployment (Cloudflare Workers Static Assets + R2)

1. In Cloudflare Dashboard -> Workers & Pages -> Create application -> From Git repository -> Connect GitHub, select `cocoa-xu/evision.app`.
2. Build command: `npm run build`, Deploy command: `npx wrangler deploy` (uses `wrangler.jsonc` with `assets.directory = "./public"`). Static asset requests are free and unlimited on the Free plan.
3. `public/_headers` enables `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (required for multi-CPU `SharedArrayBuffer`, OPFS, and Service Worker Livebook bridge).
4. Host the compressed `.erofs` images in Cloudflare R2 (or any HTTP Range-capable CDN) with `Access-Control-Allow-Origin`, `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges`, and `Cross-Origin-Resource-Policy: cross-origin`.
5. If self-hosting on another origin, configure your own Wisp proxy URL via `public/config.js` or `?wisp=wss://...`.

## License

Apache-2.0. See [LICENSE](LICENSE).
