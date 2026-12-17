// ============================================================================
// Service Worker for bridging /livebook/* HTTP requests into unkernel (guest :8080)
// - Intercepts ONLY /livebook and /livebook/* (zero impact on desktop assets)
// - Self-heals hostClientId via livebook-bridge-probe after browser idle kill
// - Adds COEP: require-corp + CORP: same-origin (or cross-origin + ACAO: * for
//   sandboxed Kino /public/* and /iframe/* assets)
// - Injects ws_shim.js right after <head> on HTML documents
// ============================================================================

const BASE_PATH = "/livebook";
const SHIM_PATH = `${BASE_PATH}/__bridge__/ws_shim.js`;

let hostClientId = null;
let bridgeTransport = "websocket"; // "websocket" | "longpoll"
let shimSourceUrl = "/bridge/ws_shim.js";

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "livebook-bridge-register") {
    hostClientId = event.source && event.source.id ? event.source.id : hostClientId;
    if (msg.transport) bridgeTransport = msg.transport;
    if (msg.shimSourceUrl) shimSourceUrl = msg.shimSourceUrl;
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true, clientId: hostClientId, transport: bridgeTransport });
      event.ports[0].close();
    }
    return;
  }
  if (msg.type === "livebook-bridge-unregister") {
    if (event.source && event.source.id === hostClientId) {
      hostClientId = null;
    }
  }
});

async function discoverHostClient() {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const appWindows = all.filter((c) => {
    try {
      return !new URL(c.url).pathname.startsWith(BASE_PATH);
    } catch {
      return false;
    }
  });
  await Promise.all(
    appWindows.map(
      (win) =>
        new Promise((resolve) => {
          const mc = new MessageChannel();
          const timer = setTimeout(() => {
            try { mc.port1.close(); } catch {}
            resolve();
          }, 1200);
          mc.port1.onmessage = (ev) => {
            clearTimeout(timer);
            try { mc.port1.close(); } catch {}
            const resp = ev.data;
            if (resp?.role === "host") {
              hostClientId = win.id;
              if (resp.transport) bridgeTransport = resp.transport;
            }
            resolve();
          };
          try {
            win.postMessage({ type: "livebook-bridge-probe" }, [mc.port2]);
          } catch {
            clearTimeout(timer);
            try { mc.port1.close(); } catch {}
            resolve();
          }
        })
    )
  );
}

async function getHostClient() {
  if (hostClientId) {
    const c = await self.clients.get(hostClientId);
    if (c) return c;
    hostClientId = null;
  }
  await discoverHostClient();
  if (hostClientId) {
    const c = await self.clients.get(hostClientId);
    if (c) return c;
    hostClientId = null;
  }
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return (
    all.find((c) => {
      try {
        return !new URL(c.url).pathname.startsWith(BASE_PATH);
      } catch {
        return true;
      }
    }) || all[0] || null
  );
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderErrorPage(title, bodyText, details = "") {
  const detailsBlock = details
    ? `<details style="font-size:12px;color:#64748b;"><summary style="cursor:pointer;">Technical details</summary>` +
      `<pre style="margin:8px 0 0;padding:10px;border-radius:8px;background:#f1f5f9;color:#334155;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(details)}</pre></details>`
    : "";
  return (
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;">` +
    `<div style="max-width:460px;width:100%;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,0.06);">` +
    `<h2 style="margin:0 0 10px;font-size:17px;font-weight:600;">${escapeHtml(title)}</h2>` +
    `<p style="margin:0 0 18px;font-size:13.5px;line-height:1.55;color:#475569;">${escapeHtml(bodyText)}</p>` +
    `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">` +
    `<button type="button" onclick="location.reload()" style="padding:8px 14px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-size:13px;font-weight:500;cursor:pointer;">Retry</button>` +
    `</div>${detailsBlock}</div></body>`
  );
}

async function maybeGunzip(bytes, contentEncoding) {
  if (!contentEncoding || !contentEncoding.toLowerCase().includes("gzip") || bytes.byteLength < 2) {
    return { bytes, gunzipped: false };
  }
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  return { bytes: out, gunzipped: true };
}

function injectShimIntoHtml(htmlBytes) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let html = dec.decode(htmlBytes);
  const tag = `<script src="${SHIM_PATH}" data-base-path="${BASE_PATH}" data-transport="${bridgeTransport}"></script>`;
  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (m) => `${m}\n    ${tag}`);
  } else {
    html = `${tag}\n${html}`;
  }
  return enc.encode(html);
}

async function handleLivebookFetch(request, url) {
  // Redirect bare /livebook -> /livebook/
  if (url.pathname === BASE_PATH) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${BASE_PATH}/${url.search}`,
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }

  // Serve ws_shim.js with COEP/CORP headers
  if (url.pathname === SHIM_PATH) {
    const r = await fetch(shimSourceUrl, { cache: "no-store" });
    const body = await r.arrayBuffer();
    return new Response(body, {
      status: r.status,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }

  const accept = (request.headers.get("accept") || "").toLowerCase();
  const wantsHtml = request.mode === "navigate" || accept.includes("text/html");

  const client = await getHostClient();
  if (!client) {
    if (wantsHtml) {
      return new Response(
        renderErrorPage(
          "Livebook runtime is not running yet",
          "Open Evision Playground and launch Livebook from the desktop to start the local server."
        ),
        {
          status: 503,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cross-Origin-Embedder-Policy": "require-corp",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        }
      );
    }
    return new Response("Livebook host bridge is not connected. Open the desktop page first.", {
      status: 503,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }

  const strippedPath = url.pathname.slice(BASE_PATH.length) || "/";
  const isSandboxedPublicAsset = strippedPath.startsWith("/iframe/") || strippedPath.startsWith("/public/");
  const reqHeaders = [];
  for (const [k, v] of request.headers.entries()) {
    reqHeaders.push([k, v]);
  }

  let bodyBuf = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    bodyBuf = await request.arrayBuffer();
  }

  const reply = await new Promise((resolve, reject) => {
    const mc = new MessageChannel();
    const timer = setTimeout(() => {
      mc.port1.close();
      reject(new Error("Livebook bridge timeout (65s)"));
    }, 65000);

    mc.port1.onmessage = (ev) => {
      clearTimeout(timer);
      mc.port1.close();
      resolve(ev.data);
    };

    const transfer = [mc.port2];
    if (bodyBuf && bodyBuf.byteLength > 0) transfer.push(bodyBuf);

    client.postMessage(
      {
        type: "livebook-http-request",
        method: request.method,
        path: strippedPath + url.search,
        headers: reqHeaders,
        body: bodyBuf,
      },
      transfer
    );
  });

  if (reply.error) {
    if (wantsHtml) {
      return new Response(
        renderErrorPage(
          "Livebook is not responding",
          "The local Livebook server inside the browser VM could not be reached. It may still be starting or restarting. Click Retry in a moment, or use Restart in the Livebook window toolbar.",
          reply.error
        ),
        {
          status: 502,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cross-Origin-Embedder-Policy": "require-corp",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        }
      );
    }
    return new Response(`Livebook guest error: ${reply.error}`, {
      status: 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": isSandboxedPublicAsset ? "cross-origin" : "same-origin",
      },
    });
  }

  const outHeaders = new Headers();
  let contentType = "";
  let contentEncoding = "";
  for (const [k, v] of reply.headers || []) {
    const lk = k.toLowerCase();
    // Skip hop-by-hop headers and set-cookie (managed by host bridge Cookie Jar)
    if (
      lk === "set-cookie" ||
      lk === "transfer-encoding" ||
      lk === "connection" ||
      lk === "keep-alive" ||
      lk === "x-frame-options"
    ) {
      continue;
    }
    if (lk === "content-type") contentType = v;
    if (lk === "content-encoding") contentEncoding = v;
    if (lk === "location" && v.startsWith("/") && !v.startsWith(BASE_PATH + "/") && v !== BASE_PATH) {
      outHeaders.append(k, BASE_PATH + v);
      continue;
    }
    outHeaders.append(k, v);
  }

  // Ensure iframe + sandboxed Kino widget subresources work inside COOP/COEP desktop
  outHeaders.set("Cross-Origin-Embedder-Policy", "require-corp");
  if (isSandboxedPublicAsset) {
    outHeaders.set("Cross-Origin-Resource-Policy", "cross-origin");
    if (!outHeaders.has("Access-Control-Allow-Origin")) {
      outHeaders.set("Access-Control-Allow-Origin", "*");
    }
  } else {
    outHeaders.set("Cross-Origin-Resource-Policy", "same-origin");
  }

  let bodyBytes = reply.body ? new Uint8Array(reply.body) : new Uint8Array(0);
  const status = reply.status || 200;

  // Synthetic Service Worker Responses are NOT auto-decoded by Chromium's HTTP
  // stack when Content-Encoding: gzip is set manually, so always gunzip here.
  if (bodyBytes.byteLength >= 2 && contentEncoding.toLowerCase().includes("gzip")) {
    const { bytes: plainBytes, gunzipped } = await maybeGunzip(bodyBytes, contentEncoding);
    if (gunzipped) {
      bodyBytes = plainBytes;
      outHeaders.delete("Content-Encoding");
      outHeaders.set("Content-Length", String(bodyBytes.byteLength));
    }
  }

  // Inject ws_shim.js into main Livebook HTML pages (skip /iframe/* sandboxed Kino frames)
  const isKinoIframe = strippedPath.startsWith("/iframe/");
  if (
    !isKinoIframe &&
    status >= 200 &&
    status < 300 &&
    contentType.toLowerCase().includes("text/html")
  ) {
    bodyBytes = injectShimIntoHtml(bodyBytes);
    outHeaders.set("Content-Length", String(bodyBytes.byteLength));
  }

  // Status codes that MUST have null body in Fetch Response
  const nullBodyStatus =
    status === 204 ||
    status === 205 ||
    status === 304 ||
    (status >= 300 && status < 400 && bodyBytes.byteLength === 0);
  return new Response(nullBodyStatus ? null : bodyBytes, {
    status,
    statusText: reply.statusText || "",
    headers: outHeaders,
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname !== BASE_PATH && !url.pathname.startsWith(BASE_PATH + "/")) return;

  event.respondWith(
    handleLivebookFetch(event.request, url).catch((err) => {
      return new Response(`Livebook SW proxy error: ${err?.message || err}`, {
        status: 502,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    })
  );
});
