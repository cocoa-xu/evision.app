// ==========================================================================
// evision.app, Single-Slot VM Snapshot Store, Persisted MAC, UI State &
// Semantic-Version Manifest Update Checker
// ==========================================================================

const DB_NAME = "evision_vm_session_v1";
const STORE_NAME = "session";
const MAC_KEY = "evision_net_mac";
const UI_STATE_KEY = "evision_ui_state_v1";
const PINNED_MANIFEST_KEY = "evision_pinned_manifest_v1";
const FRESH_BOOT_KEY = "evision_fresh_boot_once";

// ---------- Persisted Deterministic / Randomizable Network MAC ----------
export function generateRandomMac() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  // Set locally-administered bit (0x02) and clear multicast bit (0x01)
  bytes[0] = (bytes[0] & 0xfe) | 0x02;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(":");
}

export function getOrCreateNetMac() {
  const saved = localStorage.getItem(MAC_KEY);
  if (saved && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(saved)) {
    return saved.toLowerCase();
  }
  const mac = generateRandomMac();
  localStorage.setItem(MAC_KEY, mac);
  return mac;
}

export function randomizeNetMac() {
  const mac = generateRandomMac();
  localStorage.setItem(MAC_KEY, mac);
  return mac;
}

// ---------- Lightweight Desktop UI State Persistence ----------
export function saveUiState(state) {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify({ ...state, updatedAt: Date.now() }));
  } catch {}
}

export function loadUiState() {
  try {
    const raw = localStorage.getItem(UI_STATE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setFreshBootOnce() {
  try {
    sessionStorage.setItem(FRESH_BOOT_KEY, "1");
  } catch {}
}

export function consumeFreshBootOnce() {
  try {
    const v = sessionStorage.getItem(FRESH_BOOT_KEY);
    if (v) sessionStorage.removeItem(FRESH_BOOT_KEY);
    return v === "1";
  } catch {
    return false;
  }
}

// ---------- Single-Slot IndexedDB VM Snapshot Store ----------
function openSessionDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn, signal) {
  const db = await openSessionDb();
  let tx;
  const onAbort = () => {
    try { tx?.abort(); } catch {}
  };
  try {
    signal?.throwIfAborted?.();
    tx = db.transaction(STORE_NAME, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () =>
        reject(tx.error || (signal?.aborted ? signal.reason : new DOMException("IndexedDB aborted", "AbortError")));
    });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const result = await fn(tx.objectStore(STORE_NAME));
    await done;
    return result;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    db.close();
  }
}

export async function loadVmSessionMeta() {
  try {
    return (await withStore("readonly", (s) => idbReq(s.get("meta")))) || null;
  } catch {
    return null;
  }
}

export async function loadVmSession() {
  try {
    return await withStore("readonly", async (s) => {
      const [meta, blob] = await Promise.all([idbReq(s.get("meta")), idbReq(s.get("bytes"))]);
      if (!meta || !blob) return null;
      const bytes = blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(blob);
      return { meta, bytes };
    });
  } catch {
    return null;
  }
}

// Always overwrites the single "meta" + "bytes" slot atomically (never accumulates snapshots).
export async function saveVmSession(meta, encodedBytes, signal) {
  const blob = new Blob([encodedBytes], { type: "application/octet-stream" });
  const finalMeta = { ...meta, bytes: encodedBytes.byteLength, savedAt: Date.now() };
  await withStore(
    "readwrite",
    (s) => {
      s.put(finalMeta, "meta");
      s.put(blob, "bytes");
    },
    signal
  );
  return finalMeta;
}

export async function clearVmSession() {
  try {
    await withStore("readwrite", (s) => {
      s.delete("meta");
      s.delete("bytes");
    });
  } catch {}
}

// ---------- SemVer Manifest & Non-Intrusive Update Checking ----------
export function getPinnedManifest() {
  try {
    const raw = localStorage.getItem(PINNED_MANIFEST_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setPinnedManifest(manifest) {
  try {
    if (manifest) {
      localStorage.setItem(PINNED_MANIFEST_KEY, JSON.stringify(manifest));
    } else {
      localStorage.removeItem(PINNED_MANIFEST_KEY);
    }
  } catch {}
}

export async function fetchImageManifest(manifestUrl) {
  if (!manifestUrl) return null;
  try {
    const resp = await fetch(manifestUrl, { cache: "no-cache" });
    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || !data.version || !data.images?.debian?.url || !data.images?.evision?.url || !data.images?.livebook?.url) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export async function fetchAppVersion() {
  try {
    const resp = await fetch("/version.json", { cache: "no-store" });
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.appVersion ? data : null;
  } catch {
    return null;
  }
}

export function buildFallbackManifest(runtimeConfig) {
  return {
    version: runtimeConfig.imageVersion || "1.2.0",
    releasedAt: null,
    notes: "",
    fallback: true,
    images: {
      debian: { version: "13", url: runtimeConfig.distros.debian, sha256: null },
      evision: { version: runtimeConfig.imageVersion || "1.2.0", url: runtimeConfig.distros.evision, sha256: null },
      livebook: { version: "0.19.12", url: runtimeConfig.distros.livebook, sha256: null },
    },
  };
}

export function formatRelativeAge(ts) {
  if (!ts) return "just now";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const days = Math.round(hr / 24);
  return `${days} d ago`;
}
