// ============================================================================
// Service Worker for bridging /livebook/* HTTP requests into unkernel (guest :8080)
// - Intercepts ONLY /livebook and /livebook/* (zero impact on desktop assets)
// - Forwards HTTP requests over MessageChannel to livebook_bridge.js (host page)
// - Adds Cross-Origin-Embedder-Policy: require-corp + CORP: same-origin so
//   the Livebook iframe loads cleanly inside the COOP/COEP-isolated desktop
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
    }
  }
});

async function getHostClient() {
  if (hostClientId) {
    const c = await self.clients.get(hostClientId);
    if (c) return c;
  }
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Prefer a top-level window that is NOT inside /livebook/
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

  const client = await getHostClient();
  if (!client) {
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
    return new Response(`Livebook guest error: ${reply.error}`, {
      status: 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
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

  // Ensure iframe + subresources work inside COOP/COEP cross-origin isolated desktop
  outHeaders.set("Cross-Origin-Embedder-Policy", "require-corp");
  outHeaders.set("Cross-Origin-Resource-Policy", "same-origin");

  let bodyBytes = reply.body ? new Uint8Array(reply.body) : new Uint8Array(0);
  const status = reply.status || 200;

  // Synthetic Service Worker Responses are NOT auto-decoded by Chromium's HTTP
  // stack when Content-Encoding: gzip is set manually, so always gunzip here
  // (Livebook's Plug.Static ships .gz assets like app.js.gz, app.css.gz, iframe/v6.html.gz).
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
  const nullBodyStatus = status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400 && bodyBytes.byteLength === 0);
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
