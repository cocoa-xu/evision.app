// ==========================================================================
// evision.app, Frosted-Glass Web Desktop powered by unkernel + Evision 1.2
// Features: OTP 29 + Elixir 1.20 + OpenCV 5.1.0 + Native .livemd Stepper
//           + 4 GiB System OPFS + 8 GiB Personal Drive + V4L2 Camera + WebGPU + Wisp Net
// ==========================================================================
import { checkSupport, createKernel, decodeSnapshot, encodeSnapshot, resetDataDisk } from "/unkernel/dist/web.mjs";
import { RUNTIME_CONFIG } from "/config.js";
import { ICONS, WallpaperRenderer, WindowManager } from "/wm.js";
import { NOTEBOOKS, parseLivemd, renderMarkdownWithMath, escapeHtml } from "/livemd.js";
import { VirtualCameraHub } from "/camera.js";
import { createLivebookBridge } from "/bridge/livebook_bridge.js";
import {
  buildFallbackManifest,
  clearVmSession,
  consumeFreshBootOnce,
  fetchAppVersion,
  fetchImageManifest,
  formatRelativeAge,
  getOrCreateNetMac,
  getPinnedManifest,
  loadUiState,
  loadVmSession,
  randomizeNetMac,
  saveUiState,
  saveVmSession,
  setFreshBootOnce,
  setPinnedManifest,
} from "/session.js";

const $ = (id) => document.getElementById(id);

// ---------- Global Desktop State ----------
const wallpaper = new WallpaperRenderer($("wallpaper-canvas"));
const wm = new WindowManager($("desktop"), $("taskbar-windows"));

let vm = null;
let vmReady = false;
let daemon = null;
let daemonWriter = null;
let reqCounter = 0;
const pendingEvals = new Map();
let evalBusy = false;

let configuredCpus =
  RUNTIME_CONFIG.cpusOverride ??
  Math.max(1, Math.min(16, Number(localStorage.getItem("evision_cpus")) || 8));
let configuredDriveGiB = (() => {
  const saved = Number(localStorage.getItem("evision_drive_gib"));
  return saved === 16 || saved === 32 ? saved : 8;
})();
let configuredWispUrl =
  RUNTIME_CONFIG.wispOverride !== null
    ? RUNTIME_CONFIG.wispOverride
    : localStorage.getItem("evision_wisp_url") ?? RUNTIME_CONFIG.defaultWispUrl;
let configuredMac = getOrCreateNetMac();

let activeManifest = buildFallbackManifest(RUNTIME_CONFIG);
let runningAppVersion = RUNTIME_CONFIG.imageVersion;
let appVersionLoaded = false;
let hasOpfsLock = true;
let releaseOpfsLock = null;
let opfsLockAcquired = false;
let activeHasWebGPU = false;
let vmSuspended = false;
let suspendInProgress = false;
let dismissedUpdateKey = null;
let lastUpdateCheckAt = 0;
let periodicSaveTimer = null;
let periodicUpdateTimer = null;
let toastStackEl = null;
let updateToastEl = null;
let suspendedToastEl = null;
let restoredUiState = loadUiState();

let metrics = {
  bootMs: null,
  mountMs: null,
  warmupMs: null,
  daemonWarmupMs: null,
  lastEvalMs: null,
  otp: "29",
  elixir: "1.20.5",
  cpus: configuredCpus,
  cpuLimit: null,
  gpuAdapter: "Checking...",
  netState: "Connecting...",
  storageState: "Checking...",
  personalStorageState: "Checking...",
  personalPersistent: false,
  personalTotalBytes: 0,
  personalUsedBytes: 0,
  personalAvailBytes: 0,
  personalPct: 0,
};

const GITHUB_REPO_URL = "https://github.com/cocoa-xu/evision.app";
const customNotebooks = []; // Local previewed .livemd drafts
let customNotebookSeq = 0;

let currentTheme = localStorage.getItem("evision_theme") || "light";
let currentNotebookId =
  (restoredUiState?.notebookId && NOTEBOOKS.some((n) => n.id === restoredUiState.notebookId)
    ? restoredUiState.notebookId
    : NOTEBOOKS[0].id);
const notebookCache = new Map(); // file -> raw .livemd text
let liveCameraStopping = false;

// Open terminals & ordered imshow window registry
const terminalWindows = new Map();
let activeTerminalWinId = "terminal-main";
let extraTermCounter = 1;
const imshowWindows = new Map(); // title -> ctrl
const imshowOrder = []; // ordered array of titles for Left / Right / Others / Tile!
const shmCleanupQueue = [];
let activePopMenu = null;

// Switchable V4L2 Camera Hub (/dev/video0)
const cameraHub = new VirtualCameraHub({
  onStateChange: (st) => syncCameraUI(st),
});

// Lazy on-demand Livebook v0.19.12 + Pythonx v0.4.12 state
let livebookBridge = null;
let livebookProc = null;
let livebookState = "idle"; // "idle" | "starting" | "ready" | "error"
let livebookStartPromise = null;
let livebookRecoverPromise = null;
let livebookMounted = false;
let livebookNotebooksSynced = false;
let livebookBootSec = null;
let livebookPendingRoute = null;
let livebookTransport = localStorage.getItem("evision_livebook_transport") || "websocket";
let livebookRefs = null; // { stageEl, statusEl, logEl, iframe, transportSel, btnReload, btnHome, btnRestart }
let livebookLogLines = [];

// Personal Drive & Files window state
const PERSONAL_DRIVE_ROOT = "/home/user";
const WORKSPACE_ROOT = "/workspace";
let filesCurrentDir = PERSONAL_DRIVE_ROOT;
let filesRefs = null;
let filesShmSeq = 0;

// UI Refs
let pgEditor = null;
let pgHighlightCode = null;
let pgHighlightPre = null;
let pgGutter = null;
let pgConsole = null;
let pgRunBtn = null;
let pgTimingEl = null;
let pgDefaultTitle = "Preview";
let tutorialTimingEl = null;
let tutorialBodyEl = null;
let tutorialSidebarEl = null;
let camWidgetRefs = null;
let machineStatEls = {};
let machineUpdateTimer = null;

// ---------- Helpers ----------
function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function sniffImageMime(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return "image/webp";
  }
  return "image/png";
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function formatShortDate(epochSec) {
  if (!epochSec) return "";
  const d = new Date(epochSec * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${months[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`;
}

function setStatus(kind, msg) {
  $("tb-dot").className = "dot " + kind;
  $("btn-tb-status").title = msg;
}

function getXtermTheme(theme) {
  if (theme === "dark") {
    return {
      background: "#0f131d",
      foreground: "#e8eef9",
      cursor: "#60a5fa",
      cursorAccent: "#0f172a",
      selectionBackground: "#334155",
      selectionInactiveBackground: "#1e293b",
      selectionForeground: "#f8fafc",
      black: "#1e293b",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#c084fc",
      cyan: "#22d3ee",
      white: "#f1f5f9",
      brightBlack: "#64748b",
      brightRed: "#fca5a5",
      brightGreen: "#86efac",
      brightYellow: "#fde047",
      brightBlue: "#93c5fd",
      brightMagenta: "#d8b4fe",
      brightCyan: "#67e8f9",
      brightWhite: "#ffffff",
    };
  }
  return {
    background: "#f8fafc",
    foreground: "#141c2c",
    cursor: "#2563eb",
    cursorAccent: "#ffffff",
    selectionBackground: "#bfdbfe",
    selectionInactiveBackground: "#dbeafe",
    selectionForeground: "#0f172a",
    black: "#1e293b",
    red: "#dc2626",
    green: "#15803d",
    yellow: "#b45309",
    blue: "#1d4ed8",
    magenta: "#7e22ce",
    cyan: "#0e7490",
    white: "#f8fafc",
    brightBlack: "#475569",
    brightRed: "#ef4444",
    brightGreen: "#16a34a",
    brightYellow: "#d97706",
    brightBlue: "#2563eb",
    brightMagenta: "#9333ea",
    brightCyan: "#0891b2",
    brightWhite: "#0f172a",
  };
}

function applyTheme(theme) {
  currentTheme = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = currentTheme;
  localStorage.setItem("evision_theme", currentTheme);

  $("hljs-theme").href =
    currentTheme === "dark" ? "/vendor/hljs/github-dark.min.css" : "/vendor/hljs/github.min.css";
  $("btn-tb-theme").innerHTML = currentTheme === "dark" ? ICONS.sun : ICONS.moon;

  const xt = getXtermTheme(currentTheme);
  for (const tw of terminalWindows.values()) {
    tw.applyTheme(xt);
  }
  syncMachineSettingsUI();
}

async function probeWebGPU() {
  if (!navigator.gpu) {
    metrics.gpuAdapter = "Unavailable";
    return false;
  }
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) {
      metrics.gpuAdapter = "No adapter";
      return false;
    }
    const info =
      adapter.info || (typeof adapter.requestAdapterInfo === "function" ? await adapter.requestAdapterInfo() : {});
    const parts = [info.vendor, info.architecture, info.description].filter(Boolean);
    metrics.gpuAdapter = parts.length ? parts.join(", ") : "WebGPU Active";
    return true;
  } catch {
    metrics.gpuAdapter = "WebGPU Active";
    return true;
  }
}

// ---------- Floating Popup Menu Helper (for imshow batch actions) ----------
function closePopMenu() {
  if (activePopMenu) {
    activePopMenu.remove();
    activePopMenu = null;
  }
}

document.addEventListener("pointerdown", (e) => {
  if (activePopMenu && !activePopMenu.contains(e.target)) {
    closePopMenu();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePopMenu();
});

function showPopMenu(anchorX, anchorY, items, alignBottom = false) {
  closePopMenu();
  const menu = document.createElement("div");
  menu.className = "pop-menu";

  for (const it of items) {
    if (it.sep) {
      const sep = document.createElement("div");
      sep.className = "pop-sep";
      menu.appendChild(sep);
    } else if (it.heading) {
      const h = document.createElement("div");
      h.className = "pop-head";
      h.textContent = it.heading;
      menu.appendChild(h);
    } else {
      const btn = document.createElement("button");
      btn.className = "pop-item" + (it.danger ? " danger" : "");
      btn.disabled = Boolean(it.disabled);
      btn.innerHTML = `<span>${escapeHtml(it.label)}</span>` + (it.hint ? `<span style="opacity:.55;font-size:11px;">${escapeHtml(it.hint)}</span>` : "");
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        closePopMenu();
        it.onClick?.();
      });
      menu.appendChild(btn);
    }
  }

  document.body.appendChild(menu);
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, anchorX));
  const top = alignBottom
    ? Math.max(8, anchorY - mh - 6)
    : Math.max(8, Math.min(window.innerHeight - mh - 52, anchorY));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  activePopMenu = menu;
}

function openLauncherMenu(x, y) {
  showPopMenu(
    x,
    y,
    [
      { heading: "Applications" },
      { label: "Notebooks", onClick: () => openTutorialWindow() },
      { label: "Playground", onClick: () => openPlaygroundWindow() },
      { label: "Livebook", onClick: () => openLivebookWindow() },
      { label: "Files", onClick: () => openFilesWindow() },
      { label: "New Terminal", onClick: () => openExtraTerminalWindow() },
      { label: "Machine & Settings", onClick: () => openMachineWindow() },
      { sep: true },
      {
        label: "Tile Workspace",
        onClick: () => {
          openTutorialWindow();
          wm.tileDefaults("tutorial", "terminal-main");
        },
      },
      {
        label: "Tile All Images",
        hint: imshowOrder.length ? String(imshowOrder.length) : "",
        disabled: imshowOrder.length < 2,
        onClick: () => tileImshowWindows(),
      },
      {
        label: "Close All Images",
        hint: imshowOrder.length ? String(imshowOrder.length) : "",
        disabled: imshowOrder.length === 0,
        danger: true,
        onClick: () => closeImshowList([...imshowOrder]),
      },
      { sep: true },
      { label: "Add a Tutorial (GitHub)", onClick: () => window.open(buildContributingUrl(), "_blank", "noopener,noreferrer") },
      { label: "Report Issue (GitHub)", onClick: () => window.open(`${GITHUB_REPO_URL}/issues/new/choose`, "_blank", "noopener,noreferrer") },
      { sep: true },
      { label: "Reset BEAM State", onClick: () => resetBeamBindings() },
      {
        label: "Suspend Session",
        disabled: !vmReady || suspendInProgress,
        onClick: () => suspendVM(),
      },
      { label: "Reboot Linux VM", danger: true, onClick: () => rebootVM() },
    ],
    true
  );
}

function syncDesktopDriveIcon() {
  const sub = $("desktop-drive-sub");
  const btn = $("desktop-drive-icon");
  if (!sub || !btn) return;
  if (metrics.personalPersistent && metrics.personalTotalBytes > 0) {
    sub.textContent = `${formatBytes(metrics.personalUsedBytes)} / ${formatBytes(metrics.personalTotalBytes)}`;
    btn.title = `My Drive (/home/user), ${formatBytes(metrics.personalUsedBytes)} of ${formatBytes(metrics.personalTotalBytes)} used, local OPFS`;
  } else if (vmReady) {
    sub.textContent = "Memory";
    btn.title = "My Drive (/home/user), temporary memory storage (OPFS unavailable)";
  } else {
    sub.textContent = "8 GiB";
    btn.title = "Double-click to open My Drive (/home/user)";
  }
}

function initDesktopIcons() {
  const ico = $("desktop-drive-ico");
  const btn = $("desktop-drive-icon");
  const desktop = $("desktop");
  if (!btn || !ico) return;
  ico.innerHTML = ICONS.driveLarge;
  syncDesktopDriveIcon();

  btn.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    btn.classList.add("selected");
    if (e.pointerType === "touch" || wm.isMobile()) {
      openFilesWindow(PERSONAL_DRIVE_ROOT);
    }
  });
  btn.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    btn.classList.remove("selected");
    openFilesWindow(PERSONAL_DRIVE_ROOT);
  });
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openFilesWindow(PERSONAL_DRIVE_ROOT);
    }
  });
  desktop?.addEventListener("pointerdown", (e) => {
    if (!btn.contains(e.target)) {
      btn.classList.remove("selected");
    }
  });
}

// ---------- Taskbar & Clock ----------
function initTaskbar() {
  $("tb-ico-tutorial").innerHTML = ICONS.book;
  $("tb-ico-playground").innerHTML = ICONS.code;
  $("tb-ico-livebook").innerHTML = ICONS.livebook;
  $("tb-ico-files").innerHTML = ICONS.folder;
  $("tb-ico-new-term").innerHTML = ICONS.plus;
  $("tb-img-ico").innerHTML = ICONS.image;
  $("tb-cam-ico").innerHTML = ICONS.camera;
  $("btn-tb-tile").innerHTML = ICONS.tile;

  $("btn-tb-brand").addEventListener("click", (e) => {
    e.stopPropagation();
    const r = $("btn-tb-brand").getBoundingClientRect();
    openLauncherMenu(r.left, r.top);
  });
  $("btn-tb-tutorial").addEventListener("click", () => openTutorialWindow());
  $("btn-tb-playground").addEventListener("click", () => openPlaygroundWindow());
  $("btn-tb-livebook").addEventListener("click", () => openLivebookWindow());
  $("btn-tb-files").addEventListener("click", () => openFilesWindow());
  $("btn-tb-new-term").addEventListener("click", () => openExtraTerminalWindow());
  $("btn-tb-status").addEventListener("click", () => openMachineWindow());
  $("btn-tb-camera").addEventListener("click", () => {
    openTutorialWindow();
    if (tutorialSidebarEl) selectNotebook("v4l2_video", tutorialSidebarEl);
  });
  $("btn-tb-images").addEventListener("click", (e) => {
    e.stopPropagation();
    const rect = $("btn-tb-images").getBoundingClientRect();
    openTaskbarImagesMenu(rect.left, rect.top);
  });
  $("btn-tb-tile").addEventListener("click", () => {
    openTutorialWindow();
    wm.tileDefaults("tutorial", "terminal-main");
  });
  $("btn-tb-theme").addEventListener("click", () => {
    applyTheme(currentTheme === "dark" ? "light" : "dark");
  });

  const tickClock = () => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    $("clock-time").textContent = `${hh}:${mm}`;
    $("clock-date").textContent = `${now.getMonth() + 1}/${now.getDate()}/${now.getFullYear()}`;
  };
  tickClock();
  setInterval(tickClock, 15000);

  const syncLaunchers = () => {
    $("btn-tb-tutorial").style.display = wm.windows.has("tutorial") ? "none" : "inline-flex";
    $("btn-tb-playground").style.display = wm.windows.has("playground") ? "none" : "inline-flex";
    $("btn-tb-livebook").style.display = wm.windows.has("livebook") ? "none" : "inline-flex";
    $("btn-tb-files").style.display = wm.windows.has("files") ? "none" : "inline-flex";
  };
  const origCreate = wm.createWindow.bind(wm);
  wm.createWindow = (opts) => {
    const rec = origCreate(opts);
    syncLaunchers();
    return rec;
  };
  const origClose = wm.close.bind(wm);
  wm.close = (id) => {
    origClose(id);
    syncLaunchers();
  };
}

function syncCameraUI(st) {
  const dot = $("tb-cam-dot");
  const btn = $("btn-tb-camera");
  const infoText =
    `V4L2 /dev/video0, ${st.statusText}` +
    (st.streaming && st.format ? `, streaming ${st.format.width}x${st.format.height}` : ", idle");
  if (btn) btn.title = infoText;
  if (dot) {
    if (st.streaming) {
      dot.style.display = "inline-block";
      dot.className = "dot ready";
    } else {
      dot.style.display = "none";
    }
  }
  if (camWidgetRefs) {
    camWidgetRefs.statusEl.textContent = infoText;
    camWidgetRefs.modeBtns.forEach((b) => {
      b.classList.toggle("active", b.dataset.camMode === st.mode);
    });
    camWidgetRefs.stopBtn.disabled = !st.streaming;
  }
}

function syncImshowTaskbarBadge() {
  const btn = $("btn-tb-images");
  const cnt = $("tb-img-count");
  if (!btn || !cnt) return;
  const count = imshowOrder.length;
  btn.style.display = count > 0 ? "inline-flex" : "none";
  cnt.textContent = String(count);
  btn.title = `${count} open image window${count === 1 ? "" : "s"}`;
}

// ==========================================================================
// 1. Multi-Tab Frosted-Glass Terminal Window
// ==========================================================================
class TerminalWindowController {
  constructor({ id, title, shortTitle, closable }) {
    this.id = id;
    this.tabs = [];
    this.activeTabId = null;
    this.tabSeq = 0;

    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;flex:1 1 auto;min-height:0;";

    this.tabbarEl = document.createElement("div");
    this.tabbarEl.className = "term-tabbar";

    this.tabsListEl = document.createElement("div");
    this.tabsListEl.style.cssText = "display:flex;align-items:center;gap:4px;";

    const btnNewTab = document.createElement("button");
    btnNewTab.className = "term-new-tab";
    btnNewTab.innerHTML = `${ICONS.plus}<span>New Tab</span>`;
    btnNewTab.title = "Open a new bash shell tab";
    btnNewTab.addEventListener("click", () => this.addTab({ spawnNow: !!vmReady }));

    this.tabbarEl.appendChild(this.tabsListEl);
    this.tabbarEl.appendChild(btnNewTab);

    this.stageEl = document.createElement("div");
    this.stageEl.className = "term-stage";

    wrap.appendChild(this.tabbarEl);
    wrap.appendChild(this.stageEl);

    this.winRec = wm.createWindow({
      id,
      title,
      shortTitle,
      icon: ICONS.terminal,
      glass: true,
      closable,
      w: 620,
      h: 520,
      minW: 360,
      minH: 260,
      contentEl: wrap,
      onFocus: () => {
        activeTerminalWinId = id;
        const t = this.getActiveTab();
        if (t) {
          this.fitTab(t);
          setTimeout(() => t.term.focus(), 10);
        }
      },
      onResize: () => {
        const t = this.getActiveTab();
        if (t) this.fitTab(t);
      },
      onClose: () => {
        for (const t of this.tabs) {
          try { t.shell?.kill?.(); } catch {}
          try { t.term?.dispose?.(); } catch {}
        }
        terminalWindows.delete(id);
        if (activeTerminalWinId === id) activeTerminalWinId = "terminal-main";
      },
    });

    terminalWindows.set(id, this);
    this.addTab({ spawnNow: !!vmReady, isBootTab: id === "terminal-main" && !vmReady });
  }

  addTab({ spawnNow = true, isBootTab = false } = {}) {
    const tabId = `${this.id}-tab-${++this.tabSeq}`;
    const label = `bash #${this.tabSeq}`;

    const tabBtn = document.createElement("button");
    tabBtn.className = "term-tab";
    tabBtn.innerHTML = `<span>${label}</span>`;

    const closeSpan = document.createElement("span");
    closeSpan.className = "term-tab-x";
    closeSpan.textContent = "×";
    closeSpan.title = "Close tab";
    closeSpan.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeTab(tabId);
    });
    tabBtn.appendChild(closeSpan);

    tabBtn.addEventListener("click", () => this.activateTab(tabId));
    this.tabsListEl.appendChild(tabBtn);

    const paneEl = document.createElement("div");
    paneEl.className = "term-pane";
    this.stageEl.appendChild(paneEl);

    const term = new window.Terminal({
      cursorBlink: true,
      allowTransparency: false,
      fontSize: 12.8,
      lineHeight: 1.24,
      fontFamily: '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: getXtermTheme(currentTheme),
    });
    const fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(paneEl);

    const tab = {
      id: tabId,
      label,
      tabBtn,
      paneEl,
      term,
      fitAddon,
      shell: null,
      connected: false,
      isBootTab,
    };

    term.onData((data) => {
      if (tab.shell) tab.shell.write(data);
    });

    this.tabs.push(tab);
    this.activateTab(tabId);
    this._updateCloseButtons();

    if (spawnNow && vmReady) {
      this.connectShell(tab);
    } else if (!isBootTab && !vmReady) {
      term.writeln("\x1b[2mWaiting for Linux VM to finish booting…\x1b[0m");
    }

    return tab;
  }

  _updateCloseButtons() {
    const showX = this.tabs.length > 1;
    for (const t of this.tabs) {
      const x = t.tabBtn.querySelector(".term-tab-x");
      if (x) x.style.display = showX ? "inline" : "none";
    }
  }

  activateTab(tabId) {
    this.activeTabId = tabId;
    for (const t of this.tabs) {
      const act = t.id === tabId;
      t.tabBtn.classList.toggle("active", act);
      t.paneEl.classList.toggle("active", act);
    }
    const active = this.getActiveTab();
    if (active) {
      this.fitTab(active);
      setTimeout(() => active.term.focus(), 10);
    }
  }

  closeTab(tabId) {
    if (this.tabs.length <= 1) return;
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const [tab] = this.tabs.splice(idx, 1);
    try { tab.shell?.kill?.(); } catch {}
    try { tab.term?.dispose?.(); } catch {}
    tab.tabBtn.remove();
    tab.paneEl.remove();
    this._updateCloseButtons();
    if (this.activeTabId === tabId) {
      const next = this.tabs[Math.max(0, idx - 1)];
      if (next) this.activateTab(next.id);
    }
  }

  getActiveTab() {
    return this.tabs.find((t) => t.id === this.activeTabId) || this.tabs[0] || null;
  }

  fitTab(tab) {
    if (!tab) return;
    requestAnimationFrame(() => {
      try {
        tab.fitAddon.fit();
        if (tab.shell && tab.term.cols && tab.term.rows) {
          tab.shell.resize(tab.term.cols, tab.term.rows);
        }
      } catch {}
    });
  }

  applyTheme(xt) {
    for (const t of this.tabs) {
      t.term.options.theme = xt;
    }
  }

  writeBootLine(status, text, ms = null) {
    const tab = this.tabs[0];
    if (!tab) return;
    const badge =
      status === "OK"
        ? "\x1b[32m  OK  \x1b[0m"
        : status === "ERR"
        ? "\x1b[31m FAIL \x1b[0m"
        : "\x1b[36m INFO \x1b[0m";
    const timing = ms != null ? ` \x1b[2m(${ms} ms)\x1b[0m` : "";
    tab.term.writeln(`[${badge}] ${text}${timing}`);
  }

  // Clean Linux-style summary banner
  writeBootBanner() {
    const tab = this.tabs[0];
    if (!tab) return;
    const totalS = (((metrics.bootMs || 0) + (metrics.mountMs || 0) + (metrics.warmupMs || 0)) / 1000).toFixed(2);
    const cpuLabel = `${metrics.cpus} vCPU${metrics.cpus > 1 ? "s" : ""}`;
    tab.term.writeln("");
    tab.term.writeln(
      `  \x1b[1;35mevision.app\x1b[0m, ready in \x1b[1m${totalS} s\x1b[0m (${cpuLabel}, aarch64)`
    );
    tab.term.writeln(
      `  OTP ${metrics.otp}, Elixir ${metrics.elixir}, Evision 1.2, OpenCV 5.1.0`
    );
    tab.term.writeln(
      `  /dev/video0 (V4L2), WebGPU (${metrics.gpuAdapter.slice(0, 24)}), ${metrics.storageState}`
    );
    tab.term.writeln(
      `  Try \x1b[36mevision-iex\x1b[0m or \x1b[36mimshow <file>\x1b[0m`
    );
    tab.term.writeln("");
    tab.term.writeln("Welcome to \x1b[1mDebian GNU/Linux 13 (trixie)\x1b[0m on unkernel (aarch64)");
  }

  async connectAllPendingTabs() {
    for (const tab of this.tabs) {
      if (!tab.connected) {
        await this.connectShell(tab);
      }
    }
  }

  async attachShell(tab, ttySnap) {
    if (!vm || tab.connected) return false;
    tab.connected = true;
    this.fitTab(tab);
    try {
      const shell = await vm.attach(ttySnap, {
        cols: tab.term.cols || 80,
        rows: tab.term.rows || 24,
      });
      tab.shell = shell;
      const dec = new TextDecoder();
      shell.output
        .pipeTo(
          new WritableStream({
            write(chunk) {
              tab.term.write(dec.decode(chunk, { stream: true }));
            },
          })
        )
        .catch(() => {});
      this.fitTab(tab);
      return true;
    } catch {
      tab.connected = false;
      return false;
    }
  }

  async connectShell(tab) {
    if (!vm || tab.connected) return;
    tab.connected = true;
    this.fitTab(tab);
    try {
      const shell = await vm.spawn("bash", ["-l"], {
        cols: tab.term.cols || 80,
        rows: tab.term.rows || 24,
        detachable: true,
        user: "root",
        cwd: "/workspace",
        env: {
          PATH: "/opt/evision/bin:/opt/evision/elixir/bin:/opt/evision/erlang/bin:/run/kw/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          TERM: "xterm-256color",
          ELIXIR_ERL_OPTIONS: "+fnu",
          ERL_LIBS: "/opt/evision/apps",
          MIX_HOME: "/data/mix",
          HEX_HOME: "/data/hex",
          XDG_CACHE_HOME: "/data/cache",
          PYTHONX_CACHE_DIR: "/data/cache/pythonx",
          EVISION_DRIVE: "/home/user",
          PS1: "\\[\\e[36m\\]evision\\[\\e[0m\\]:\\[\\e[34m\\]\\w\\[\\e[0m\\]\\$ ",
        },
      });
      tab.shell = shell;
      const dec = new TextDecoder();
      shell.output
        .pipeTo(
          new WritableStream({
            write(chunk) {
              tab.term.write(dec.decode(chunk, { stream: true }));
            },
          })
        )
        .catch(() => {});
      this.fitTab(tab);
    } catch (e) {
      tab.connected = false;
      tab.term.writeln(`\r\n\x1b[31mFailed to spawn bash: ${e.message}\x1b[0m`);
    }
  }

  sendCommand(cmd) {
    const tab = this.getActiveTab();
    if (!tab || !tab.shell) return false;
    wm.focus(this.id);
    tab.shell.write(cmd.trimEnd() + "\n");
    tab.term.focus();
    return true;
  }
}

function openExtraTerminalWindow() {
  extraTermCounter += 1;
  const id = `terminal-extra-${extraTermCounter}`;
  new TerminalWindowController({
    id,
    title: `Terminal #${extraTermCounter}`,
    shortTitle: `Terminal #${extraTermCounter}`,
    closable: true,
  });
}

function runBashInTerminal(cmd) {
  const tw = terminalWindows.get(activeTerminalWinId) || terminalWindows.get("terminal-main");
  if (!tw) return;
  tw.sendCommand(cmd);
}

// ==========================================================================
// 2. Dynamic imshow Desktop Windows + Batch Management (Tile / Close L/R/Others/All)
// ==========================================================================
function closeImshowList(titles) {
  for (const t of [...titles]) {
    const ctrl = imshowWindows.get(t);
    if (ctrl) wm.close(ctrl.winId);
  }
}

function tileImshowWindows() {
  const list = imshowOrder.map((t) => imshowWindows.get(t)).filter(Boolean);
  if (!list.length || wm.isMobile()) return;

  const stage = wm.getStageRect();
  const tutOpen = wm.windows.has("tutorial") && !wm.windows.get("tutorial").minimized;
  const startX = tutOpen ? Math.min(Math.round(stage.w * 0.44), (wm.windows.get("tutorial").el.offsetWidth || 560) + 28) : 16;
  const areaW = Math.max(360, stage.w - startX - 16);
  const areaH = Math.max(300, stage.h - 32);

  const cols = list.length <= 1 ? 1 : list.length <= 4 ? 2 : Math.ceil(Math.sqrt(list.length));
  const rows = Math.ceil(list.length / cols);
  const gap = 12;
  const cellW = Math.max(300, Math.floor((areaW - gap * (cols - 1)) / cols));
  const cellH = Math.max(230, Math.floor((areaH - gap * (rows - 1)) / rows));

  list.forEach((ctrl, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    wm.restore(ctrl.winId);
    wm.setRect(ctrl.winId, {
      x: startX + c * (cellW + gap),
      y: 16 + r * (cellH + gap),
      w: cellW,
      h: cellH,
    });
  });
}

function openImshowContextMenu(title, x, y, alignBottom = false) {
  const idx = imshowOrder.indexOf(title);
  const leftTitles = idx > 0 ? imshowOrder.slice(0, idx) : [];
  const rightTitles = idx >= 0 && idx < imshowOrder.length - 1 ? imshowOrder.slice(idx + 1) : [];
  const otherTitles = imshowOrder.filter((t) => t !== title);

  showPopMenu(
    x,
    y,
    [
      { heading: `Image Windows (${imshowOrder.length})` },
      {
        label: "Tile All Images",
        hint: `${imshowOrder.length}`,
        disabled: imshowOrder.length < 2,
        onClick: () => tileImshowWindows(),
      },
      { sep: true },
      {
        label: "Close Others",
        hint: otherTitles.length ? `${otherTitles.length}` : "",
        disabled: otherTitles.length === 0,
        onClick: () => closeImshowList(otherTitles),
      },
      {
        label: "Close Left",
        hint: leftTitles.length ? `${leftTitles.length}` : "",
        disabled: leftTitles.length === 0,
        onClick: () => closeImshowList(leftTitles),
      },
      {
        label: "Close Right",
        hint: rightTitles.length ? `${rightTitles.length}` : "",
        disabled: rightTitles.length === 0,
        onClick: () => closeImshowList(rightTitles),
      },
      { sep: true },
      {
        label: "Close All Images",
        hint: `${imshowOrder.length}`,
        danger: true,
        disabled: imshowOrder.length === 0,
        onClick: () => closeImshowList([...imshowOrder]),
      },
    ],
    alignBottom
  );
}

function openTaskbarImagesMenu(x, y) {
  const items = [
    { heading: `Open Images (${imshowOrder.length})` },
    {
      label: "Tile All Images",
      disabled: imshowOrder.length < 2,
      onClick: () => tileImshowWindows(),
    },
    {
      label: "Close All Images",
      danger: true,
      disabled: imshowOrder.length === 0,
      onClick: () => closeImshowList([...imshowOrder]),
    },
  ];
  if (imshowOrder.length) {
    items.push({ sep: true });
    imshowOrder.forEach((t, i) => {
      items.push({
        label: `${i + 1}. ${t}`,
        onClick: () => {
          const ctrl = imshowWindows.get(t);
          if (ctrl) wm.focus(ctrl.winId);
        },
      });
    });
  }
  showPopMenu(x, y, items, true);
}

async function handleImshowCommand(ctx) {
  const [title = "Preview", shmName, shape = "", matType = ""] = ctx.args;
  if (!shmName || !vm) return { exitCode: 1 };
  if (liveCameraStopping && title.startsWith("Live")) return 0;

  const shmFile = await vm.shm.open(shmName);
  const bytes = await shmFile.read();
  if (typeof shmFile.close === "function") {
    try { await shmFile.close(); } catch {}
  }

  if (shmName.startsWith("imshow_")) {
    shmCleanupQueue.push(shmName);
    if (shmCleanupQueue.length >= 24) {
      const batch = shmCleanupQueue.splice(0, 20);
      vm.exec("rm", ["-f", ...batch.map((n) => `/dev/shm/${n}`)], { user: "root" }).catch(() => {});
    }
  }

  const mime = sniffImageMime(bytes);
  await showImshowWindow({ title, bytes, mime, shape, matType });
  return 0;
}

async function showImshowWindow({ title, bytes, mime, shape, matType }) {
  const blob = new Blob([bytes], { type: mime });
  const bitmap = await createImageBitmap(blob);
  const imgW = bitmap.width;
  const imgH = bitmap.height;
  const kb = (bytes.length / 1024).toFixed(1);
  const cleanType = (matType || "").replace(/\s*·\s*/g, ", ");
  const metaParts = [`${imgW}x${imgH}`];
  if (shape) metaParts.push(shape);
  if (cleanType) metaParts.push(cleanType);
  metaParts.push(`${kb} KB`);
  const defaultMeta = metaParts.join(", ");
  const isLiveWindow = title.startsWith("Live, ") || title.startsWith("Live ");

  let ctrl = imshowWindows.get(title);
  if (!ctrl) {
    const winId = `imshow:${title}`;
    const stage = document.createElement("div");
    stage.className = "imshow-stage";

    const canvas = document.createElement("canvas");
    canvas.className = "imshow-canvas";
    stage.appendChild(canvas);

    const footer = document.createElement("div");
    const infoEl = document.createElement("span");
    infoEl.style.cssText =
      "font-family:var(--font-mono);font-size:11.2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    infoEl.textContent = defaultMeta;

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;align-items:center;gap:5px;flex:none;";

    if (isLiveWindow) {
      const btnStop = document.createElement("button");
      btnStop.className = "btn sm";
      btnStop.textContent = "■ Stop";
      btnStop.title = "Stop live /dev/video0 stream";
      btnStop.addEventListener("click", () => stopLiveCamera());
      actions.appendChild(btnStop);
    }

    const btnZoom = document.createElement("button");
    btnZoom.className = "btn sm";
    btnZoom.textContent = "100%";
    btnZoom.title = "Toggle Fit / Actual 1:1 size";

    const btnSave = document.createElement("button");
    btnSave.className = "btn sm";
    btnSave.textContent = "Save";

    const btnMore = document.createElement("button");
    btnMore.className = "btn sm";
    btnMore.textContent = "⋯";
    btnMore.title = "Window actions: Tile / Close Others / Close Left / Close Right / Close All";
    btnMore.addEventListener("click", (e) => {
      e.stopPropagation();
      const r = btnMore.getBoundingClientRect();
      openImshowContextMenu(title, r.right - 196, r.top, true);
    });

    actions.appendChild(btnZoom);
    actions.appendChild(btnSave);
    actions.appendChild(btnMore);
    footer.appendChild(infoEl);
    footer.appendChild(actions);

    const desktopRect = wm.getStageRect();
    const maxW = Math.min(640, Math.round(desktopRect.w * 0.46));
    const maxH = Math.min(520, Math.round(desktopRect.h * 0.66));
    const scale = Math.min(1, (maxW - 24) / Math.max(1, imgW), (maxH - 96) / Math.max(1, imgH));
    const winW = Math.max(380, Math.round(imgW * scale) + 28);
    const winH = Math.max(300, Math.round(imgH * scale) + 96);
    const existingCount = imshowOrder.length;
    const initX = Math.max(
      20,
      Math.min(desktopRect.w - winW - 24, Math.round(desktopRect.w * 0.48) + (existingCount % 5) * 28)
    );
    const initY = Math.max(20, Math.min(desktopRect.h - winH - 24, 44 + (existingCount % 5) * 28));

    ctrl = {
      title,
      winId,
      canvas,
      ctx: canvas.getContext("2d", { willReadFrequently: true }),
      infoEl,
      defaultMeta,
      lastBlob: blob,
      actualSize: false,
      hovering: false,
    };

    btnZoom.addEventListener("click", () => {
      ctrl.actualSize = !ctrl.actualSize;
      canvas.classList.toggle("actual-size", ctrl.actualSize);
      btnZoom.textContent = ctrl.actualSize ? "Fit" : "100%";
    });

    btnSave.addEventListener("click", () => {
      const url = URL.createObjectURL(ctrl.lastBlob);
      const a = document.createElement("a");
      a.href = url;
      const ext = mime === "image/jpeg" ? "jpg" : "png";
      a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "evision"}.${ext}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });

    canvas.addEventListener("mousemove", (e) => {
      ctrl.hovering = true;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = Math.max(0, Math.min(canvas.width - 1, Math.floor(((e.clientX - rect.left) / rect.width) * canvas.width)));
      const py = Math.max(0, Math.min(canvas.height - 1, Math.floor(((e.clientY - rect.top) / rect.height) * canvas.height)));
      try {
        const d = ctrl.ctx.getImageData(px, py, 1, 1).data;
        ctrl.infoEl.textContent = `(${px}, ${py}), RGB(${d[0]}, ${d[1]}, ${d[2]})`;
      } catch {}
    });
    canvas.addEventListener("mouseleave", () => {
      ctrl.hovering = false;
      ctrl.infoEl.textContent = ctrl.defaultMeta;
    });

    ctrl.winRec = wm.createWindow({
      id: winId,
      title: title,
      shortTitle: title.replace(/^Live,\s*/, ""),
      icon: ICONS.image,
      closable: true,
      x: initX,
      y: initY,
      w: winW,
      h: winH,
      minW: 300,
      minH: 230,
      contentEl: stage,
      footerEl: footer,
      onClose: () => {
        imshowWindows.delete(title);
        const pos = imshowOrder.indexOf(title);
        if (pos !== -1) imshowOrder.splice(pos, 1);
        syncImshowTaskbarBadge();
        if (isLiveWindow) stopLiveCamera();
      },
    });

    // Right-click on titlebar OR taskbar chip opens the batch management menu!
    const titlebar = ctrl.winRec.el.querySelector(".win-titlebar");
    titlebar?.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openImshowContextMenu(title, e.clientX, e.clientY, false);
    });
    ctrl.winRec.tbBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openImshowContextMenu(title, e.clientX, e.clientY, true);
    });

    imshowWindows.set(title, ctrl);
    imshowOrder.push(title);
    syncImshowTaskbarBadge();
  } else {
    ctrl.defaultMeta = defaultMeta;
    ctrl.lastBlob = blob;
    if (!ctrl.hovering) ctrl.infoEl.textContent = defaultMeta;
    if (!isLiveWindow) {
      const isRangeActive = document.activeElement?.tagName === "INPUT" && document.activeElement?.type === "range";
      if (!wm.isMobile() || !isRangeActive) {
        wm.focus(ctrl.winId);
      }
    }
  }

  if (ctrl.canvas.width !== imgW || ctrl.canvas.height !== imgH) {
    ctrl.canvas.width = imgW;
    ctrl.canvas.height = imgH;
  }
  ctrl.ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
}

// ==========================================================================
// 3. Interactive .livemd Notebook Window (KDE Settings-Style 2-Pane)
// ==========================================================================
function findNotebookById(id) {
  return NOTEBOOKS.find((n) => n.id === id) || customNotebooks.find((n) => n.id === id) || NOTEBOOKS[0];
}

function buildContributingUrl() {
  return `${GITHUB_REPO_URL}/blob/main/CONTRIBUTING.md`;
}

function buildSuggestTutorialUrl() {
  return `${GITHUB_REPO_URL}/issues/new?template=new-tutorial.yml`;
}

function buildNotebookEditUrl(nb) {
  return `${GITHUB_REPO_URL}/edit/main/public${nb.file}`;
}

function buildNotebookBlobUrl(nb) {
  return `${GITHUB_REPO_URL}/blob/main/public${nb.file}`;
}

function buildNewTutorialPrUrl(fileName, rawText = "") {
  const safeFile = (fileName || "my_tutorial.livemd").endsWith(".livemd")
    ? fileName || "my_tutorial.livemd"
    : `${fileName}.livemd`;
  const params = new URLSearchParams();
  params.set("filename", safeFile);
  if (rawText && rawText.length <= 3500) {
    params.set("value", rawText);
  }
  return `${GITHUB_REPO_URL}/new/main/public/notebooks?${params.toString()}`;
}

function buildTutorialIssueUrl(nb, { step = null, issueType = null, errorOutput = null } = {}) {
  const params = new URLSearchParams();
  params.set("template", "tutorial-issue.yml");
  const label = nb?.shortTitle || nb?.fileName || "Notebook";
  const repoPath = nb?.file && !nb.isLocal ? `public${nb.file}` : nb?.fileName || "";
  params.set("title", step ? `[Tutorial Error] ${label} (Step ${step})` : `[Tutorial] ${label}`);
  if (repoPath) params.set("notebook", repoPath);
  if (step) params.set("step", `Step ${step}`);
  if (issueType) params.set("issue_type", issueType);
  if (errorOutput) params.set("error_output", String(errorOutput).slice(0, 1200));
  params.set(
    "environment",
    `Evision Playground v${runningAppVersion || activeManifest?.version || "1.2"}, OTP ${metrics.otp}, Elixir ${metrics.elixir}`
  );
  return `${GITHUB_REPO_URL}/issues/new?${params.toString()}`;
}

function openLocalLivemdDraft(fileName, rawText, guestPath = null) {
  const safeName = (fileName || "draft.livemd").replace(/[\/\0]/g, "_").trim() || "draft.livemd";
  const parsed = parseLivemd(rawText, { shortTitle: safeName.replace(/\.livemd$/i, "") });
  const existing = customNotebooks.find((n) => n.fileName === safeName && n.guestPath === guestPath);
  let rec;
  if (existing) {
    existing.rawText = rawText;
    existing.shortTitle = parsed.title.slice(0, 26);
    rec = existing;
  } else {
    rec = {
      id: `local_${++customNotebookSeq}`,
      section: "Local Drafts",
      num: "★",
      shortTitle: parsed.title.slice(0, 26),
      fileName: safeName,
      guestPath,
      rawText,
      isLocal: true,
      lead: guestPath
        ? `Live preview of ${guestPath}. Run every step here before submitting to GitHub.`
        : `Live preview of local file ${safeName}. Run every step here before submitting to GitHub.`,
    };
    customNotebooks.push(rec);
  }
  currentNotebookId = rec.id;
  openTutorialWindow();
  if (tutorialSidebarEl) renderTutorialSidebar(tutorialSidebarEl);
  renderCurrentNotebook();
}

function buildNotebookContributeCard(nb, rawText) {
  const card = document.createElement("section");
  card.className = "nb-contribute-card";

  if (nb.isLocal) {
    card.innerHTML = `
      <div class="nb-contribute-head">
        <span class="nb-contribute-title">Ready to share this tutorial?</span>
        <span class="nb-contribute-path">${escapeHtml(nb.fileName)}</span>
      </div>
      <p class="nb-contribute-desc">
        Previewing your .livemd draft in the interactive runner. Once every step looks right, submit it to the public repository via pull request or issue.
      </p>
      <div class="nb-contribute-actions">
        <a class="btn primary sm" href="${escapeHtml(buildNewTutorialPrUrl(nb.fileName, rawText))}" target="_blank" rel="noopener noreferrer">
          ${ICONS.edit}<span>Create File on GitHub</span>
        </a>
        <a class="btn sm" href="${escapeHtml(buildSuggestTutorialUrl())}" target="_blank" rel="noopener noreferrer">
          ${ICONS.plus}<span>Submit via Issue</span>
        </a>
        <button class="btn sm" type="button" id="nb-btn-copy-src">
          ${ICONS.copy}<span>Copy .livemd</span>
        </button>
        <a class="btn subtle sm" href="${escapeHtml(buildContributingUrl())}" target="_blank" rel="noopener noreferrer">
          <span>Contributing Guide</span>${ICONS.externalLink}
        </a>
      </div>
    `;
    const btnCopy = card.querySelector("#nb-btn-copy-src");
    btnCopy?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(rawText);
        btnCopy.innerHTML = `${ICONS.copy}<span>Copied!</span>`;
        setTimeout(() => {
          btnCopy.innerHTML = `${ICONS.copy}<span>Copy .livemd</span>`;
        }, 1200);
      } catch {}
    });
    return card;
  }

  const repoPath = `public${nb.file}`;
  card.innerHTML = `
    <div class="nb-contribute-head">
      <span class="nb-contribute-title">Improve this tutorial</span>
      <span class="nb-contribute-path">${escapeHtml(repoPath)}</span>
    </div>
    <p class="nb-contribute-desc">
      Spotted a typo, broken step, or unclear explanation? Edit this .livemd file directly on GitHub, report an issue, or contribute a new tutorial.
    </p>
    <div class="nb-contribute-actions">
      <a class="btn primary sm" href="${escapeHtml(buildNotebookEditUrl(nb))}" target="_blank" rel="noopener noreferrer">
        ${ICONS.edit}<span>Edit on GitHub</span>
      </a>
      <a class="btn sm" href="${escapeHtml(buildTutorialIssueUrl(nb))}" target="_blank" rel="noopener noreferrer">
        ${ICONS.flag}<span>Report Issue</span>
      </a>
      <a class="btn sm" href="${escapeHtml(buildSuggestTutorialUrl())}" target="_blank" rel="noopener noreferrer">
        ${ICONS.plus}<span>Add a Tutorial</span>
      </a>
      <a class="btn subtle sm" href="${escapeHtml(buildNotebookBlobUrl(nb))}" target="_blank" rel="noopener noreferrer">
        <span>View Source</span>${ICONS.externalLink}
      </a>
    </div>
  `;
  return card;
}

function renderTutorialSidebar(sidebar) {
  sidebar.innerHTML = "";

  let lastSec = null;
  for (const nb of NOTEBOOKS) {
    if (nb.section !== lastSec) {
      lastSec = nb.section;
      const secEl = document.createElement("div");
      secEl.className = "sidebar-section";
      secEl.textContent = nb.section;
      sidebar.appendChild(secEl);
    }
    const btn = document.createElement("button");
    btn.className = "chapter-item" + (nb.id === currentNotebookId ? " active" : "");
    btn.dataset.notebookId = nb.id;
    btn.innerHTML = `<span class="chapter-num">${nb.num}</span><span class="chapter-label">${escapeHtml(nb.shortTitle)}</span>`;
    btn.addEventListener("click", () => selectNotebook(nb.id, sidebar));
    sidebar.appendChild(btn);
  }

  if (customNotebooks.length > 0) {
    const secEl = document.createElement("div");
    secEl.className = "sidebar-section";
    secEl.textContent = "Local Drafts";
    sidebar.appendChild(secEl);

    for (const nb of customNotebooks) {
      const btn = document.createElement("button");
      btn.className = "chapter-item" + (nb.id === currentNotebookId ? " active" : "");
      btn.dataset.notebookId = nb.id;
      btn.title = nb.fileName;
      btn.innerHTML =
        `<span class="chapter-num">${nb.num}</span>` +
        `<span class="chapter-label">${escapeHtml(nb.shortTitle)}</span>`;

      const rmBtn = document.createElement("span");
      rmBtn.className = "chapter-remove";
      rmBtn.title = "Close local preview";
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = customNotebooks.findIndex((c) => c.id === nb.id);
        if (idx !== -1) customNotebooks.splice(idx, 1);
        if (currentNotebookId === nb.id) {
          currentNotebookId = NOTEBOOKS[0].id;
        }
        renderTutorialSidebar(sidebar);
        renderCurrentNotebook();
      });
      btn.appendChild(rmBtn);
      btn.addEventListener("click", () => selectNotebook(nb.id, sidebar));
      sidebar.appendChild(btn);
    }
  }

  const footer = document.createElement("div");
  footer.className = "sidebar-footer";

  const localInput = document.createElement("input");
  localInput.type = "file";
  localInput.accept = ".livemd,.md,text/markdown";
  localInput.style.display = "none";
  localInput.addEventListener("change", async () => {
    const file = localInput.files?.[0];
    localInput.value = "";
    if (!file) return;
    const txt = await file.text();
    openLocalLivemdDraft(file.name, txt, null);
  });

  const btnLocal = document.createElement("button");
  btnLocal.className = "sidebar-action";
  btnLocal.type = "button";
  btnLocal.title = "Preview and run a local .livemd draft in the stepper";
  btnLocal.innerHTML = `<span class="act-ico">${ICONS.upload}</span><span>Open Local .livemd</span>`;
  btnLocal.addEventListener("click", () => localInput.click());

  const linkAdd = document.createElement("a");
  linkAdd.className = "sidebar-action";
  linkAdd.href = buildContributingUrl();
  linkAdd.target = "_blank";
  linkAdd.rel = "noopener noreferrer";
  linkAdd.title = "Learn how to add a tutorial to evision.app";
  linkAdd.innerHTML = `<span class="act-ico">${ICONS.plus}</span><span>Add a Tutorial</span>`;

  const linkIssue = document.createElement("a");
  linkIssue.className = "sidebar-action";
  linkIssue.href = `${GITHUB_REPO_URL}/issues/new/choose`;
  linkIssue.target = "_blank";
  linkIssue.rel = "noopener noreferrer";
  linkIssue.title = "Report an error or suggest an improvement on GitHub";
  linkIssue.innerHTML = `<span class="act-ico">${ICONS.flag}</span><span>Report Issue</span>`;

  footer.appendChild(localInput);
  footer.appendChild(btnLocal);
  footer.appendChild(linkAdd);
  footer.appendChild(linkIssue);
  sidebar.appendChild(footer);
}

function openTutorialWindow() {
  if (wm.windows.has("tutorial")) {
    wm.focus("tutorial");
    return;
  }

  const layout = document.createElement("div");
  layout.className = "tutorial-layout";

  const sidebar = document.createElement("aside");
  sidebar.className = "tutorial-sidebar";
  tutorialSidebarEl = sidebar;

  const content = document.createElement("article");
  content.className = "tutorial-content md-body";
  tutorialBodyEl = content;

  renderTutorialSidebar(sidebar);

  layout.appendChild(sidebar);
  layout.appendChild(content);

  const footer = document.createElement("div");
  tutorialTimingEl = document.createElement("span");
  tutorialTimingEl.textContent = "";

  const fBtns = document.createElement("div");
  fBtns.style.cssText = "display:flex;align-items:center;gap:6px;";

  const btnReset = document.createElement("button");
  btnReset.className = "btn sm";
  btnReset.textContent = "↺ Reset State";
  btnReset.title = "Clear Elixir variable bindings";
  btnReset.addEventListener("click", () => resetBeamBindings());

  const btnOpenPg = document.createElement("button");
  btnOpenPg.className = "btn sm";
  btnOpenPg.textContent = "Open Playground";
  btnOpenPg.addEventListener("click", () => openPlaygroundWindow());

  const btnOpenLb = document.createElement("button");
  btnOpenLb.className = "btn sm";
  btnOpenLb.textContent = "Open in Livebook";
  btnOpenLb.title = "Open this notebook in full Livebook";
  btnOpenLb.addEventListener("click", async () => {
    const nb = findNotebookById(currentNotebookId);
    if (nb?.isLocal) {
      if (nb.guestPath) {
        openLivebookWindow(`/open?path=${encodeURIComponent(nb.guestPath)}`);
        return;
      }
      if (vm && vmReady) {
        const dest = joinGuestPath(PERSONAL_DRIVE_ROOT, nb.fileName);
        try {
          await writeGuestFileBytes(dest, new TextEncoder().encode(nb.rawText));
          await vm.exec("sync", [], { user: "root" }).catch(() => {});
          nb.guestPath = dest;
          openLivebookWindow(`/open?path=${encodeURIComponent(dest)}`);
          return;
        } catch {}
      }
      openLivebookWindow(LIVEBOOK_QUICKSTART_ROUTE);
      return;
    }
    const fname = nb?.file?.split("/").pop();
    const targetPath =
      fname && fname.endsWith(".livemd")
        ? `/open?path=${encodeURIComponent(`/workspace/notebooks/${fname}`)}`
        : LIVEBOOK_QUICKSTART_ROUTE;
    openLivebookWindow(targetPath);
  });

  fBtns.appendChild(btnReset);
  fBtns.appendChild(btnOpenPg);
  fBtns.appendChild(btnOpenLb);
  footer.appendChild(tutorialTimingEl);
  footer.appendChild(fBtns);

  wm.createWindow({
    id: "tutorial",
    title: "Evision Notebooks",
    shortTitle: "Notebooks",
    icon: ICONS.book,
    closable: true,
    w: 740,
    h: 590,
    minW: 440,
    minH: 320,
    contentEl: layout,
    footerEl: footer,
  });

  renderCurrentNotebook();
}

function selectNotebook(notebookId, sidebarEl) {
  currentNotebookId = notebookId;
  sidebarEl.querySelectorAll(".chapter-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.notebookId === notebookId);
  });
  renderCurrentNotebook();
  persistDesktopState();
}

async function fetchNotebookSource(nb) {
  if (nb.isLocal) return nb.rawText;
  if (notebookCache.has(nb.file)) return notebookCache.get(nb.file);
  const resp = await fetch(nb.file);
  if (!resp.ok) throw new Error(`Failed to load ${nb.file} (HTTP ${resp.status})`);
  const txt = await resp.text();
  notebookCache.set(nb.file, txt);
  return txt;
}

function replaceWidgetMarker(container, markerName, el) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) {
    if (walker.currentNode.nodeValue.trim() === `WIDGET:${markerName}`) {
      walker.currentNode.parentNode.replaceChild(el, walker.currentNode);
      return true;
    }
  }
  container.appendChild(el);
  return false;
}

async function renderCurrentNotebook() {
  if (!tutorialBodyEl) return;
  camWidgetRefs = null;
  const nb = findNotebookById(currentNotebookId);

  tutorialBodyEl.innerHTML = `<p class="lead">Loading ${escapeHtml(nb.isLocal ? nb.fileName : nb.file)}...</p>`;
  let rawText;
  try {
    rawText = await fetchNotebookSource(nb);
  } catch (e) {
    tutorialBodyEl.innerHTML = `<p style="color:var(--red);">${escapeHtml(e.message)}</p>`;
    return;
  }

  const parsed = parseLivemd(rawText, nb);
  tutorialBodyEl.innerHTML = "";

  // Header
  const headerWrap = document.createElement("div");
  if (nb.hero) {
    headerWrap.innerHTML = `
      <div class="hero-card">
        <img class="hero-logo" src="/evision-logo.png" alt="Evision" />
        <div>
          <h1>${escapeHtml(parsed.title)}</h1>
          <p>${escapeHtml(nb.lead)}</p>
        </div>
      </div>`;
  } else {
    const badge = nb.isLocal
      ? `<span class="step-pill" style="margin-bottom:6px;">Local .livemd preview, ${parsed.totalSteps} steps</span>`
      : nb.official
        ? `<span class="step-pill done" style="margin-bottom:6px;">Official .livemd, ${parsed.totalSteps} steps</span>`
        : `<span class="step-pill" style="margin-bottom:6px;">${parsed.totalSteps} steps</span>`;
    headerWrap.innerHTML = `${badge}<h1>${escapeHtml(parsed.title)}</h1><p class="lead">${escapeHtml(nb.lead)}</p>`;
  }
  tutorialBodyEl.appendChild(headerWrap);

  // Track executable Elixir cells in order for "Run Up To Here"
  const stepCells = [];

  for (const blk of parsed.blocks) {
    if (blk.kind === "md") {
      const sec = document.createElement("div");
      sec.innerHTML = renderMarkdownWithMath(blk.text);
      tutorialBodyEl.appendChild(sec);
    } else if (blk.kind === "setup") {
      const det = document.createElement("details");
      det.className = "livemd-setup";
      let hlCode = escapeHtml(blk.raw);
      if (window.hljs) {
        try {
          hlCode = window.hljs.highlight(blk.raw, { language: "elixir" }).value;
        } catch {}
      }
      det.innerHTML =
        `<summary>Preloaded dependencies (${escapeHtml(blk.deps.join(", "))}), click to view Mix.install</summary>` +
        `<pre><code class="hljs language-elixir">${hlCode}</code></pre>`;
      tutorialBodyEl.appendChild(det);
    } else if (blk.kind === "cell") {
      const card = document.createElement("div");
      card.className = "code-card";

      const bar = document.createElement("div");
      bar.className = "code-card-bar";

      const leftInfo = document.createElement("span");
      leftInfo.className = "step-badge";
      const stepPill = document.createElement("span");
      stepPill.className = "step-pill";
      stepPill.textContent = `Step ${blk.step}`;
      const langLbl = document.createElement("span");
      langLbl.className = "code-card-lang";
      langLbl.textContent = blk.lang === "elixir" ? "elixir" : "bash";
      leftInfo.appendChild(stepPill);
      leftInfo.appendChild(langLbl);

      const actions = document.createElement("div");
      actions.className = "code-card-actions";

      const outBox = document.createElement("div");
      outBox.className = "cell-out";
      outBox.style.display = "none";

      const cellRecord = {
        nb,
        step: blk.step,
        lang: blk.lang,
        code: blk.code,
        defaultTitle: blk.defaultTitle,
        stepPill,
        outBox,
      };
      if (blk.lang === "elixir") stepCells.push(cellRecord);

      if (blk.lang === "elixir") {
        const btnRun = document.createElement("button");
        btnRun.className = "btn primary sm";
        btnRun.textContent = "▶ Run";
        btnRun.title = `Run Step ${blk.step}`;
        btnRun.addEventListener("click", () => runSingleNotebookCell(cellRecord));

        actions.appendChild(btnRun);

        if (blk.step > 1) {
          const btnUpTo = document.createElement("button");
          btnUpTo.className = "btn sm";
          btnUpTo.textContent = "▶▶ Run 1.." + blk.step;
          btnUpTo.title = `Run Steps 1 through ${blk.step} sequentially`;
          btnUpTo.addEventListener("click", () => runNotebookCellsUpTo(stepCells, blk.step));
          actions.appendChild(btnUpTo);
        }

        const btnPg = document.createElement("button");
        btnPg.className = "btn sm";
        btnPg.textContent = "↗ Playground";
        btnPg.addEventListener("click", () => openPlaygroundWindow(blk.code, blk.defaultTitle));
        actions.appendChild(btnPg);
      } else {
        const btnTerm = document.createElement("button");
        btnTerm.className = "btn primary sm";
        btnTerm.textContent = "▸ Terminal";
        btnTerm.addEventListener("click", () => runBashInTerminal(blk.code));
        actions.appendChild(btnTerm);
      }

      const btnCopy = document.createElement("button");
      btnCopy.className = "btn subtle sm";
      btnCopy.textContent = "Copy";
      btnCopy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(blk.code);
          btnCopy.textContent = "Copied!";
          setTimeout(() => (btnCopy.textContent = "Copy"), 1100);
        } catch {}
      });
      actions.appendChild(btnCopy);

      bar.appendChild(leftInfo);
      bar.appendChild(actions);

      const pre = document.createElement("pre");
      const codeEl = document.createElement("code");
      if (window.hljs) {
        try {
          const hlLang = blk.lang === "sh" ? "bash" : blk.lang;
          codeEl.innerHTML = window.hljs.highlight(blk.code, { language: hlLang }).value;
          codeEl.className = `hljs language-${hlLang}`;
        } catch {
          codeEl.textContent = blk.code;
        }
      } else {
        codeEl.textContent = blk.code;
      }
      pre.appendChild(codeEl);

      card.appendChild(bar);
      card.appendChild(pre);
      card.appendChild(outBox);
      tutorialBodyEl.appendChild(card);
    }
  }

  mountTutorialWidgets(tutorialBodyEl, nb);
  tutorialBodyEl.appendChild(buildNotebookContributeCard(nb, rawText));
  tutorialBodyEl.scrollTop = 0;
}

async function runSingleNotebookCell(cell) {
  liveCameraStopping = false;
  syncPlaygroundCode(cell.code, cell.defaultTitle);
  cell.outBox.style.display = "block";
  cell.outBox.classList.remove("err");
  cell.outBox.textContent = "Running...";

  const res = await evalInBeam(cell.code, cell.defaultTitle);
  if (!res) {
    cell.outBox.textContent = "VM is still booting, please wait a second.";
    return false;
  }

  if (res.ok) {
    cell.stepPill.classList.add("done");
    cell.stepPill.textContent = `✓ Step ${cell.step}`;
    const lines = [];
    if (res.stdout?.trim()) lines.push(res.stdout.trimEnd());
    lines.push("=> " + res.value);
    cell.outBox.classList.remove("err");
    cell.outBox.innerHTML =
      `<div class="cell-out-meta"><span>${res.has_image ? "Displayed in imshow window" : "Evaluated"}</span><span>${res.elapsed_ms} ms</span></div>` +
      escapeHtml(lines.join("\n"));
    return true;
  } else {
    const errText = (res.stdout ? res.stdout + "\n" : "") + res.error;
    cell.outBox.classList.add("err");
    const reportLink =
      cell.nb && !cell.nb.isLocal
        ? `<a class="cell-err-report" href="${escapeHtml(
            buildTutorialIssueUrl(cell.nb, {
              step: cell.step,
              issueType: "Code error or failing step",
              errorOutput: errText,
            })
          )}" target="_blank" rel="noopener noreferrer">${ICONS.flag}<span>Report this error</span></a>`
        : "";
    cell.outBox.innerHTML =
      `<div class="cell-out-meta"><span>Error, ${res.elapsed_ms} ms</span>${reportLink}</div>` +
      escapeHtml(errText);
    return false;
  }
}

async function runNotebookCellsUpTo(stepCells, targetStep) {
  for (const cell of stepCells) {
    if (cell.step > targetStep) break;
    const ok = await runSingleNotebookCell(cell);
    if (!ok) break;
  }
}

function mountTutorialWidgets(container, nb) {
  if (nb.widget === "camera-source") {
    const widget = document.createElement("div");
    widget.className = "interactive-widget";
    widget.innerHTML = `
      <div class="widget-title">
        <span>V4L2 Video Input Source (/dev/video0)</span>
        <button class="btn sm" id="cam-btn-stop" disabled>■ Stop Stream</button>
      </div>
      <div class="cam-source-bar">
        <button class="btn sm" data-cam-mode="studio">Test Scene</button>
        <button class="btn sm" data-cam-mode="webcam">Webcam</button>
        <button class="btn sm" data-cam-mode="video">Video File</button>
        <button class="btn sm" data-cam-mode="screen">Screen Capture</button>
        <input type="file" id="cam-video-input" accept="video/*" style="display:none" />
      </div>
      <div class="cam-status-line">
        <span id="cam-status-text">V4L2 /dev/video0, idle</span>
      </div>
    `;
    replaceWidgetMarker(container, "camera-source", widget);

    const statusEl = widget.querySelector("#cam-status-text");
    const stopBtn = widget.querySelector("#cam-btn-stop");
    const videoInput = widget.querySelector("#cam-video-input");
    const modeBtns = [...widget.querySelectorAll("[data-cam-mode]")];

    camWidgetRefs = { statusEl, stopBtn, modeBtns, grid: null };
    syncCameraUI({
      mode: cameraHub.mode,
      statusText: cameraHub.statusText,
      streaming: cameraHub.streaming,
      format: cameraHub.streamFormat,
    });

    stopBtn.addEventListener("click", () => stopLiveCamera());
    widget.querySelector('[data-cam-mode="studio"]').addEventListener("click", () => cameraHub.useStudio());
    widget.querySelector('[data-cam-mode="webcam"]').addEventListener("click", async () => {
      try { await cameraHub.useWebcam(); } catch (e) { statusEl.textContent = `Webcam error: ${e.message}`; }
    });
    widget.querySelector('[data-cam-mode="screen"]').addEventListener("click", async () => {
      try { await cameraHub.useScreenShare(); } catch (e) { statusEl.textContent = `Screen share error: ${e.message}`; }
    });
    widget.querySelector('[data-cam-mode="video"]').addEventListener("click", () => videoInput.click());
    videoInput.addEventListener("change", async () => {
      const f = videoInput.files?.[0];
      if (!f) return;
      try { await cameraHub.useVideoFile(f); } catch (e) { statusEl.textContent = `Video error: ${e.message}`; }
    });
  }

  if (nb.widget === "canny-sliders") {
    const slWidget = document.createElement("div");
    slWidget.className = "interactive-widget";
    slWidget.innerHTML = `
      <div class="widget-title">
        <span>Gaussian & Canny Parameter Explorer</span>
        <button class="btn primary sm" id="w-canny-run">▶ Run</button>
      </div>
      <div class="slider-row">
        <label>Blur kernel</label>
        <input type="range" id="w-sl-blur" min="1" max="15" step="2" value="5" />
        <span class="val" id="w-val-blur">5</span>
      </div>
      <div class="slider-row">
        <label>Threshold 1</label>
        <input type="range" id="w-sl-t1" min="10" max="200" step="5" value="60" />
        <span class="val" id="w-val-t1">60</span>
      </div>
      <div class="slider-row">
        <label>Threshold 2</label>
        <input type="range" id="w-sl-t2" min="40" max="300" step="5" value="160" />
        <span class="val" id="w-val-t2">160</span>
      </div>
    `;
    replaceWidgetMarker(container, "canny-sliders", slWidget);

    const buildCode = () => {
      const blur = Number(slWidget.querySelector("#w-sl-blur").value);
      const t1 = Number(slWidget.querySelector("#w-sl-t1").value);
      const t2 = Number(slWidget.querySelector("#w-sl-t2").value);
      slWidget.querySelector("#w-val-blur").textContent = String(blur);
      slWidget.querySelector("#w-val-t1").textContent = String(t1);
      slWidget.querySelector("#w-val-t2").textContent = String(t2);
      return (
        `img = Evision.imread("/opt/evision/samples/dnn_detection_test.jpg")\n` +
        `gray = Evision.cvtColor(img, Evision.Constant.cv_COLOR_BGR2GRAY())\n` +
        `blurred = Evision.gaussianBlur(gray, {${blur}, ${blur}}, 1.4)\n` +
        `Evision.canny(blurred, ${t1}, ${t2}) |> imshow("Canny Edges")`
      );
    };

    let debounce = null;
    const triggerRun = () => {
      const code = buildCode();
      syncPlaygroundCode(code, "Canny Edges");
      evalInBeam(code, "Canny Edges");
    };

    slWidget.querySelector("#w-canny-run").addEventListener("click", triggerRun);
    for (const sel of ["#w-sl-blur", "#w-sl-t1", "#w-sl-t2"]) {
      slWidget.querySelector(sel).addEventListener("input", () => {
        buildCode();
        clearTimeout(debounce);
        debounce = setTimeout(triggerRun, 60);
      });
    }
  }

  if (nb.widget === "yunet-photo") {
    const widget = document.createElement("div");
    widget.className = "interactive-widget";
    widget.innerHTML = `
      <div class="widget-title">
        <span>Run YuNet ONNX on a Local Photo (/dev/shm)</span>
      </div>
      <div class="upload-drop">
        <input type="file" id="w-yunet-file" accept="image/*" style="font-size:12px;max-width:260px;" />
        <button class="btn primary sm" id="w-yunet-run" disabled>▶ Detect Faces</button>
      </div>
      <div id="w-yunet-hint" style="font-size:11.5px;color:var(--muted);">
        Image bytes stay 100% local in guest RAM (/dev/shm). Draws bounding boxes & 5 facial landmarks.
      </div>
    `;
    replaceWidgetMarker(container, "yunet-photo", widget);

    let fileBytes = null;
    let fileSeq = 0;
    const fileInput = widget.querySelector("#w-yunet-file");
    const runBtn = widget.querySelector("#w-yunet-run");
    const hint = widget.querySelector("#w-yunet-hint");

    fileInput.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      fileBytes = new Uint8Array(await file.arrayBuffer());
      runBtn.disabled = false;
      hint.textContent = `Loaded ${file.name} (${(fileBytes.length / 1024).toFixed(1)} KB), ready to detect.`;
    });

    runBtn.addEventListener("click", async () => {
      if (!vm || !fileBytes) return;
      const name = `yunet_in_${Date.now()}_${++fileSeq}.bin`;
      const f = await vm.shm.create(name, fileBytes.length);
      await f.write(0, fileBytes);
      if (typeof f.close === "function") {
        try { await f.close(); } catch {}
      }
      const code =
        `model = "/workspace/yunet.onnx"\n` +
        `url = "https://github.com/opencv/opencv_zoo/raw/fd2da740ebc6d0fe489d86cb55133148978cd82e/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"\n` +
        `unless File.exists?(model), do: {_, 0} = System.cmd("curl", ["-fsSL", url, "-o", model])\n\n` +
        `img = Evision.imread("/dev/shm/${name}")\n` +
        `{h, w, _} = img.shape\n` +
        `img = if w > 960, do: Evision.resize(img, {960, round(h * 960 / w)}), else: img\n` +
        `{ih, iw, _} = img.shape\n\n` +
        `detector = Evision.FaceDetectorYN.create(model, "", {iw, ih}, score_threshold: 0.65)\n` +
        `{_, faces} = Evision.FaceDetectorYN.detect(detector, img)\n` +
        `vis = case faces do\n` +
        `  %Evision.Mat{shape: {n, 15}} when n > 0 ->\n` +
        `    IO.puts("Detected #{n} face(s)")\n` +
        `    faces |> Evision.Mat.to_nx() |> Nx.to_list()\n` +
        `    |> Enum.reduce(img, fn [x, y, bw, bh, re_x, re_y, le_x, le_y, n_x, n_y, rm_x, rm_y, lm_x, lm_y, score], acc ->\n` +
        `      acc\n` +
        `      |> Evision.rectangle({round(x), round(y)}, {round(x + bw), round(y + bh)}, {74, 222, 128}, thickness: 2)\n` +
        `      |> Evision.circle({round(re_x), round(re_y)}, 3, {56, 189, 248}, thickness: -1)\n` +
        `      |> Evision.circle({round(le_x), round(le_y)}, 3, {56, 189, 248}, thickness: -1)\n` +
        `      |> Evision.circle({round(n_x), round(n_y)}, 3, {250, 204, 21}, thickness: -1)\n` +
        `      |> Evision.circle({round(rm_x), round(rm_y)}, 3, {244, 114, 182}, thickness: -1)\n` +
        `      |> Evision.circle({round(lm_x), round(lm_y)}, 3, {244, 114, 182}, thickness: -1)\n` +
        `      |> Evision.putText("#{Float.round(score * 100, 1)}%", {round(x), max(16, round(y) - 6)},\n` +
        `          Evision.Constant.cv_FONT_HERSHEY_SIMPLEX(), 0.52, {74, 222, 128}, thickness: 2)\n` +
        `    end)\n` +
        `  _ ->\n` +
        `    IO.puts("No faces detected above threshold 0.65")\n` +
        `    img\n` +
        `end\n` +
        `vis |> imshow("YuNet Face Detection")`;
      syncPlaygroundCode(code, "YuNet Face Detection");
      evalInBeam(code, "YuNet Face Detection");
    });
  }
}

// ==========================================================================
// 4. Playground Window (Syntax-Highlighted Elixir Editor + Persistent BEAM)
// ==========================================================================
function updatePlaygroundHighlight() {
  if (!pgEditor || !pgHighlightCode || !pgGutter) return;
  const src = pgEditor.value;
  const renderSrc = src.endsWith("\n") ? src + " " : src;

  if (window.hljs) {
    try {
      pgHighlightCode.innerHTML = window.hljs.highlight(renderSrc, { language: "elixir" }).value;
    } catch {
      pgHighlightCode.innerHTML = escapeHtml(renderSrc);
    }
  } else {
    pgHighlightCode.innerHTML = escapeHtml(renderSrc);
  }

  const lineCount = src.split("\n").length;
  let nums = "";
  for (let i = 1; i <= lineCount; i++) {
    nums += i + (i < lineCount ? "\n" : "");
  }
  pgGutter.textContent = nums;
  syncPlaygroundScroll();
}

function syncPlaygroundScroll() {
  if (!pgEditor) return;
  const sl = pgEditor.scrollLeft;
  const st = pgEditor.scrollTop;
  if (pgHighlightCode) {
    pgHighlightCode.style.transform = `translate3d(${-sl}px, ${-st}px, 0)`;
  }
  if (pgGutter) {
    pgGutter.style.transform = `translate3d(0, ${-st}px, 0)`;
  }
}

function syncPlaygroundCode(code, defaultTitle = "Preview") {
  pgDefaultTitle = defaultTitle;
  if (pgEditor) {
    pgEditor.value = code;
    updatePlaygroundHighlight();
  }
}

function logPlayground(text, isErr = false) {
  if (!pgConsole) return;
  pgConsole.textContent = text;
  pgConsole.classList.toggle("err", isErr);
}

function openPlaygroundWindow(initialCode = null, defaultTitle = "Preview") {
  if (initialCode != null) pgDefaultTitle = defaultTitle;
  if (wm.windows.has("playground")) {
    if (initialCode != null && pgEditor) {
      pgEditor.value = initialCode;
      updatePlaygroundHighlight();
    }
    wm.focus("playground");
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "pg-body";

  const toolbar = document.createElement("div");
  toolbar.className = "pg-toolbar";

  const leftGrp = document.createElement("div");
  leftGrp.style.cssText = "display:flex;align-items:center;gap:6px;";

  pgRunBtn = document.createElement("button");
  pgRunBtn.className = "btn primary sm";
  pgRunBtn.textContent = "▶ Run (⌘/Ctrl+Enter)";
  pgRunBtn.disabled = !daemonWriter;

  const btnReset = document.createElement("button");
  btnReset.className = "btn sm";
  btnReset.textContent = "↺ Reset";
  btnReset.addEventListener("click", () => resetBeamBindings());

  leftGrp.appendChild(pgRunBtn);
  leftGrp.appendChild(btnReset);

  pgTimingEl = document.createElement("span");
  pgTimingEl.style.cssText = "font-family:var(--font-mono);font-size:11.5px;color:var(--muted);";
  pgTimingEl.textContent = metrics.lastEvalMs != null ? `${metrics.lastEvalMs} ms` : "";

  toolbar.appendChild(leftGrp);
  toolbar.appendChild(pgTimingEl);

  const editorWrap = document.createElement("div");
  editorWrap.className = "pg-editor-wrap";

  const gutterBox = document.createElement("div");
  gutterBox.className = "pg-gutter";
  gutterBox.setAttribute("aria-hidden", "true");
  pgGutter = document.createElement("div");
  pgGutter.className = "pg-gutter-inner";
  gutterBox.appendChild(pgGutter);

  const codeStage = document.createElement("div");
  codeStage.className = "pg-code-stage";

  pgHighlightPre = document.createElement("pre");
  pgHighlightPre.className = "pg-highlight";
  pgHighlightPre.setAttribute("aria-hidden", "true");
  pgHighlightCode = document.createElement("code");
  pgHighlightCode.className = "hljs language-elixir";
  pgHighlightPre.appendChild(pgHighlightCode);

  pgEditor = document.createElement("textarea");
  pgEditor.className = "pg-editor";
  pgEditor.wrap = "off";
  pgEditor.setAttribute("wrap", "off");
  pgEditor.spellcheck = false;
  pgEditor.autocapitalize = "off";
  pgEditor.autocomplete = "off";
  pgEditor.setAttribute("autocorrect", "off");
  pgEditor.value =
    initialCode ||
    restoredUiState?.playgroundCode ||
    `img = Evision.imread("/opt/evision/samples/dnn_detection_test.jpg")\n` +
      `gray = Evision.cvtColor(img, Evision.Constant.cv_COLOR_BGR2GRAY())\n` +
      `edges = Evision.canny(Evision.gaussianBlur(gray, {5, 5}, 1.4), 60, 160)\n` +
      `edges |> imshow("Canny Edges")`;

  codeStage.appendChild(pgHighlightPre);
  codeStage.appendChild(pgEditor);
  editorWrap.appendChild(gutterBox);
  editorWrap.appendChild(codeStage);

  pgConsole = document.createElement("pre");
  pgConsole.className = "pg-console";
  pgConsole.textContent = daemonWriter ? "Ready." : "Starting...";

  pgRunBtn.addEventListener("click", () => {
    liveCameraStopping = false;
    evalInBeam(pgEditor.value, pgDefaultTitle);
  });
  pgEditor.addEventListener("input", () => updatePlaygroundHighlight());
  pgEditor.addEventListener("scroll", () => syncPlaygroundScroll());
  pgEditor.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      liveCameraStopping = false;
      evalInBeam(pgEditor.value, pgDefaultTitle);
    } else if (e.key === "Tab") {
      e.preventDefault();
      const s = pgEditor.selectionStart;
      const end = pgEditor.selectionEnd;
      if (e.shiftKey) {
        const lineStart = pgEditor.value.lastIndexOf("\n", s - 1) + 1;
        const prefix = pgEditor.value.slice(lineStart, lineStart + 2);
        const remove = prefix === "  " ? 2 : prefix.startsWith(" ") ? 1 : 0;
        if (remove > 0) {
          pgEditor.value = pgEditor.value.slice(0, lineStart) + pgEditor.value.slice(lineStart + remove);
          pgEditor.selectionStart = Math.max(lineStart, s - remove);
          pgEditor.selectionEnd = Math.max(lineStart, end - remove);
          updatePlaygroundHighlight();
        }
      } else {
        pgEditor.value = pgEditor.value.slice(0, s) + "  " + pgEditor.value.slice(end);
        pgEditor.selectionStart = pgEditor.selectionEnd = s + 2;
        updatePlaygroundHighlight();
      }
    } else if (e.key === "Enter") {
      const s = pgEditor.selectionStart;
      const end = pgEditor.selectionEnd;
      const lineStart = pgEditor.value.lastIndexOf("\n", s - 1) + 1;
      const curLine = pgEditor.value.slice(lineStart, s);
      const indentMatch = curLine.match(/^[ \t]*/);
      const extra = /\b(do|fn\b.*->)\s*$/.test(curLine.trimEnd()) ? "  " : "";
      const indent = (indentMatch ? indentMatch[0] : "") + extra;
      if (indent) {
        e.preventDefault();
        pgEditor.value = pgEditor.value.slice(0, s) + "\n" + indent + pgEditor.value.slice(end);
        pgEditor.selectionStart = pgEditor.selectionEnd = s + 1 + indent.length;
        updatePlaygroundHighlight();
      }
    }
  });

  wrap.appendChild(toolbar);
  wrap.appendChild(editorWrap);
  wrap.appendChild(pgConsole);

  wm.createWindow({
    id: "playground",
    title: "Playground",
    shortTitle: "Playground",
    icon: ICONS.code,
    closable: true,
    w: 600,
    h: 490,
    minW: 360,
    minH: 280,
    contentEl: wrap,
    onClose: () => {
      pgEditor = null;
      pgHighlightCode = null;
      pgHighlightPre = null;
      pgGutter = null;
      pgConsole = null;
      pgRunBtn = null;
      pgTimingEl = null;
    },
  });

  updatePlaygroundHighlight();
}

// ==========================================================================
// 4.5. Livebook + Pythonx Desktop Window (Lazy EROFS + SW / WebSocket Bridge)
// ==========================================================================
const LIVEBOOK_QUICKSTART_PATH = "/workspace/evision_pythonx_quickstart.livemd";
const LIVEBOOK_QUICKSTART_ROUTE = `/open?path=${encodeURIComponent(LIVEBOOK_QUICKSTART_PATH)}`;

const LIVEBOOK_QUICKSTART = `# Evision and Pythonx Quickstart

This Livebook runs locally inside your browser on WebAssembly Linux. \`Evision\` (OpenCV 5.1.0), \`Kino\`, and \`Pythonx\` (with bundled Python 3.13.5) are preloaded, so you can evaluate these cells immediately without waiting for \`Mix.install\`.

More CV notebooks are available in \`/workspace/notebooks\`. All files saved under \`/workspace\` persist on your 4 GiB OPFS disk.

## 1. Preloaded Evision, Nx, and Kino

\`\`\`elixir
{:ok, _} = Application.ensure_all_started(:evision)
{:ok, _} = Application.ensure_all_started(:kino)

img = Evision.imread("/opt/evision/samples/dnn_detection_test.jpg")
gray = Evision.cvtColor(img, Evision.Constant.cv_COLOR_BGR2GRAY())
edges = Evision.canny(Evision.gaussianBlur(gray, {5, 5}, 1.4), 60, 160)

Kino.Layout.grid([img, edges], columns: 2)
\`\`\`

Returning an \`Evision.Mat\` directly also renders interactive Image, Raw, and Numerical tabs via \`Kino.Render\`.

\`\`\`elixir
Evision.imread("/opt/evision/samples/logo.png")
|> Evision.resize({320, 320})
\`\`\`

## 2. Preloaded Pythonx with Python 3.13.5

\`\`\`elixir
{:ok, _} = Application.ensure_all_started(:pythonx)

case Pythonx.init(
       System.fetch_env!("PYTHONX_DL_PATH"),
       System.fetch_env!("PYTHONX_HOME"),
       System.fetch_env!("PYTHONX_EXECUTABLE")
     ) do
  :ok -> :initialized
  {:error, _} -> :already_initialized
end

{result, _globals} =
  Pythonx.eval(
    """
    import sys, math
    {"python": sys.version.split()[0], "pi_squared": round(math.pi ** 2, 6)}
    """,
    %{}
  )

Pythonx.decode(result)
\`\`\`

## 3. Pass OpenCV Stats from Elixir to Python

\`\`\`elixir
img = Evision.imread("/opt/evision/samples/logo.png")
{h, w, c} = img.shape
mean_bgr = img |> Evision.Mat.to_nx(Nx.BinaryBackend) |> Nx.mean(axes: [0, 1]) |> Nx.to_flat_list()

{summary, _} =
  Pythonx.eval(
    """
    b, g, r = mean_bgr[:3]
    luma = 0.114 * b + 0.587 * g + 0.299 * r
    f"{w}x{h} ({c} ch), mean RGB=({r:.1f}, {g:.1f}, {b:.1f}), luma={luma:.1f}"
    """,
    %{"w" => w, "h" => h, "c" => c, "mean_bgr" => mean_bgr}
  )

Pythonx.decode(summary)
\`\`\`
`;

function appendLivebookLog(line, isErr = false) {
  const clean = String(line || "").replace(/\r/g, "").trimEnd();
  if (!clean) return;
  livebookLogLines.push(clean);
  if (livebookLogLines.length > 80) livebookLogLines = livebookLogLines.slice(-80);
  if (livebookRefs?.logEl) {
    livebookRefs.logEl.textContent = livebookLogLines.join("\n");
    livebookRefs.logEl.classList.toggle("err", isErr);
    livebookRefs.logEl.scrollTop = livebookRefs.logEl.scrollHeight;
  }
}

function setLivebookStatus(text) {
  if (livebookRefs?.statusEl) {
    livebookRefs.statusEl.textContent = text;
  }
}

function renderLivebookLoader(heading, subtitle, isErr = false) {
  if (!livebookRefs?.stageEl) return;
  livebookRefs.iframe = null;
  livebookRefs.stageEl.innerHTML = `
    <div class="lb-loader">
      <h2>${escapeHtml(heading)}</h2>
      <p>${escapeHtml(subtitle)}</p>
      <pre class="lb-log${isErr ? " err" : ""}" id="lb-log-box"></pre>
    </div>
  `;
  livebookRefs.logEl = livebookRefs.stageEl.querySelector("#lb-log-box");
  if (livebookRefs.logEl) {
    livebookRefs.logEl.textContent = livebookLogLines.join("\n");
    livebookRefs.logEl.scrollTop = livebookRefs.logEl.scrollHeight;
  }
}

function mountLivebookIframe(initialPath = LIVEBOOK_QUICKSTART_ROUTE) {
  if (!livebookRefs?.stageEl || !livebookBridge) return;
  livebookRefs.logEl = null;
  livebookRefs.iframe = livebookBridge.mountIframe(livebookRefs.stageEl, initialPath);
  if (livebookRefs.btnReload) livebookRefs.btnReload.disabled = false;
  if (livebookRefs.btnHome) livebookRefs.btnHome.disabled = false;
  if (livebookRefs.btnQuickstart) livebookRefs.btnQuickstart.disabled = false;
  setLivebookStatus(livebookBootSec != null ? `Ready, ${livebookBootSec} s` : "Ready");
}

async function syncNotebooksToWorkspace() {
  if (livebookNotebooksSynced || !vm) return;
  const lines = [
    "set -e",
    "mkdir -p /workspace/notebooks /data/livebook_data /data/mix /data/hex /data/cache/pythonx",
    `if [ ! -f ${LIVEBOOK_QUICKSTART_PATH} ] || ! grep -q "Kino.Layout.grid" ${LIVEBOOK_QUICKSTART_PATH}; then echo '${toBase64Utf8(LIVEBOOK_QUICKSTART)}' | base64 -d > ${LIVEBOOK_QUICKSTART_PATH}; fi`,
  ];

  for (const nb of NOTEBOOKS) {
    try {
      let raw = await fetchNotebookSource(nb);
      const fname = nb.file.split("/").pop();
      if (!fname || !fname.endsWith(".livemd")) continue;
      // For hands-on desktop notebooks that use imshow/live_camera without Mix.install,
      // prepend a tiny setup cell so they run cleanly when opened in standalone Livebook too.
      if (!nb.official && !raw.includes("Mix.install") && !raw.includes("import Evision.Web")) {
        raw = raw.replace(
          /^(# [^\n]+\n)/,
          `$1\n\`\`\`elixir\n{:ok, _} = Application.ensure_all_started(:evision)\n{:ok, _} = Application.ensure_all_started(:kino)\nimport Evision.Web\n\`\`\`\n`
        );
      }
      lines.push(
        `if [ ! -f "/workspace/notebooks/${fname}" ]; then echo '${toBase64Utf8(raw)}' | base64 -d > "/workspace/notebooks/${fname}"; fi`
      );
    } catch {}
  }

  await vm.exec("sh", ["-c", lines.join("\n")], { user: "root" });
  livebookNotebooksSynced = true;
}

const ENABLE_ZRAM_SWAP_CMD =
  'if [ -b /dev/zram0 ] && ! grep -q zram0 /proc/swaps 2>/dev/null; then ' +
  'echo zstd > /sys/block/zram0/comp_algorithm 2>/dev/null || echo lz4 > /sys/block/zram0/comp_algorithm 2>/dev/null || true; ' +
  'echo 1073741824 > /sys/block/zram0/disksize 2>/dev/null && mkswap /dev/zram0 >/dev/null 2>&1 && swapon /dev/zram0 >/dev/null 2>&1 || true; ' +
  'fi\n';

const PROTECT_BEAM_OOM_CMD =
  'for p in /proc/[0-9]*; do ' +
  '[ "$(cat "$p/comm" 2>/dev/null)" = "beam.smp" ] && echo -300 > "$p/oom_score_adj" 2>/dev/null || true; ' +
  'done';

const LIVEBOOK_STOP_CMD =
  'touch /tmp/livebook.stop\n' +
  'if [ -f /tmp/livebook-sup.pid ]; then\n' +
  '  SPID=$(cat /tmp/livebook-sup.pid 2>/dev/null)\n' +
  '  [ -n "$SPID" ] && kill "$SPID" 2>/dev/null || true\n' +
  '  rm -f /tmp/livebook-sup.pid\n' +
  'fi\n' +
  'if [ -f /tmp/livebook-beam.pid ]; then\n' +
  '  BPID=$(cat /tmp/livebook-beam.pid 2>/dev/null)\n' +
  '  [ -n "$BPID" ] && kill "$BPID" 2>/dev/null || true\n' +
  'fi\n' +
  'for p in /proc/[0-9]*; do\n' +
  '  pid="${p#/proc/}"\n' +
  '  [ "$pid" = "$$" ] && continue\n' +
  '  if tr "\\0" " " < "$p/cmdline" 2>/dev/null | grep -q "/opt/livebook/[r]el/"; then\n' +
  '    kill "$pid" 2>/dev/null || true\n' +
  '  fi\n' +
  'done\n' +
  'i=0\n' +
  'while [ "$i" -lt 25 ]; do\n' +
  '  alive=0\n' +
  '  for p in /proc/[0-9]*; do\n' +
  '    pid="${p#/proc/}"\n' +
  '    [ "$pid" = "$$" ] && continue\n' +
  '    if tr "\\0" " " < "$p/cmdline" 2>/dev/null | grep -q "/opt/livebook/[r]el/"; then\n' +
  '      alive=1\n' +
  '      break\n' +
  '    fi\n' +
  '  done\n' +
  '  [ "$alive" -eq 0 ] && break\n' +
  '  sleep 0.1\n' +
  '  i=$((i+1))\n' +
  'done\n' +
  'rm -f /tmp/livebook-beam.pid /tmp/livebook.stop\n';

async function launchLivebookSupervisor() {
  if (!vm) return;
  const supScript =
    '#!/bin/sh\n' +
    'echo $$ > /tmp/livebook-sup.pid\n' +
    'rm -f /tmp/livebook.stop\n' +
    'while [ ! -f /tmp/livebook.stop ]; do\n' +
    '  /opt/livebook/bin/livebook-server >>/tmp/livebook.log 2>&1 &\n' +
    '  LPID=$!\n' +
    '  echo "$LPID" > /tmp/livebook-beam.pid\n' +
    '  wait "$LPID" || true\n' +
    '  [ -f /tmp/livebook.stop ] && break\n' +
    '  sleep 1\n' +
    'done\n' +
    'rm -f /tmp/livebook-sup.pid /tmp/livebook-beam.pid\n';

  await vm.exec(
    "sh",
    [
      "-c",
      `rm -f /tmp/livebook.log /tmp/livebook.stop\n` +
        `echo '${toBase64Utf8(supScript)}' | base64 -d > /tmp/run-livebook.sh\n` +
        `chmod +x /tmp/run-livebook.sh\n` +
        `setsid sh /tmp/run-livebook.sh </dev/null >/dev/null 2>&1 &`,
    ],
    {
      user: "root",
      cwd: "/workspace",
      env: {
        HOME: "/data/livebook_home",
        RELEASE_TMP: "/tmp/livebook_rel",
        LIVEBOOK_PORT: "8080",
        LIVEBOOK_IP: "127.0.0.1",
        LIVEBOOK_IFRAME_PORT: "8081",
        LIVEBOOK_TOKEN_ENABLED: "false",
        LIVEBOOK_SHUTDOWN_ENABLED: "false",
        LIVEBOOK_BASE_URL_PATH: "/livebook",
        LIVEBOOK_IFRAME_URL: `${location.origin}/livebook/iframe/v6.html`,
        LIVEBOOK_HOME: "/workspace",
        LIVEBOOK_DATA_PATH: "/data/livebook_data",
        MIX_HOME: "/data/mix",
        HEX_HOME: "/data/hex",
        XDG_CACHE_HOME: "/data/cache",
        PYTHONX_CACHE_DIR: "/data/cache/pythonx",
      },
    }
  );
}

async function ensureLivebookHealthy() {
  if (!vm || !vmReady || !livebookMounted) {
    throw new Error("Livebook is not mounted.");
  }
  if (livebookRecoverPromise) return livebookRecoverPromise;
  livebookRecoverPromise = (async () => {
    try {
      const quick = await vm.fetch("http://127.0.0.1:8080/public/health").catch(() => null);
      if (quick && quick.status === 200) return;

      setLivebookStatus("Recovering...");
      await vm.exec("sh", ["-c", ENABLE_ZRAM_SWAP_CMD], { user: "root" }).catch(() => {});

      const supCheck = await vm.exec(
        "sh",
        ["-c", 'SPID=$(cat /tmp/livebook-sup.pid 2>/dev/null); [ -n "$SPID" ] && kill -0 "$SPID" 2>/dev/null && echo ALIVE || echo DEAD'],
        { user: "root" }
      );
      if (!(supCheck.stdout || "").includes("ALIVE")) {
        await vm.exec("sh", ["-c", LIVEBOOK_STOP_CMD], { user: "root" }).catch(() => {});
        await launchLivebookSupervisor();
      }

      for (let i = 0; i < 180; i++) {
        if (!vm) throw new Error("VM stopped during Livebook recovery.");
        try {
          const r = await vm.fetch("http://127.0.0.1:8080/public/health");
          if (r.status === 200) {
            await vm.exec("sh", ["-c", PROTECT_BEAM_OOM_CMD], { user: "root" }).catch(() => {});
            livebookState = "ready";
            setLivebookStatus(livebookBootSec != null ? `Ready, ${livebookBootSec} s` : "Ready");
            return;
          }
        } catch {}
        if (i === 40) {
          // If supervisor did not recover within 10s, cleanly restart it once
          await vm.exec("sh", ["-c", LIVEBOOK_STOP_CMD], { user: "root" }).catch(() => {});
          await launchLivebookSupervisor();
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error("Livebook recovery timed out.");
    } finally {
      livebookRecoverPromise = null;
    }
  })();
  return livebookRecoverPromise;
}

async function stopLivebookServer() {
  if (livebookProc) {
    try { livebookProc.kill?.(); } catch {}
    livebookProc = null;
  }
  if (vm) {
    try {
      await vm.exec("sh", ["-c", LIVEBOOK_STOP_CMD], { user: "root" });
    } catch {}
  }
  livebookState = "idle";
  livebookStartPromise = null;
  livebookRecoverPromise = null;
  livebookBootSec = null;
}

async function ensureLivebookStarted(targetRoute = LIVEBOOK_QUICKSTART_ROUTE) {
  if (livebookState === "ready" && livebookBridge) {
    mountLivebookIframe(targetRoute);
    return;
  }
  if (livebookStartPromise) {
    livebookPendingRoute = targetRoute;
    return livebookStartPromise;
  }
  livebookPendingRoute = targetRoute;

  livebookStartPromise = (async () => {
    const t0 = performance.now();
    livebookState = "starting";
    livebookLogLines = [];

    if (!vmReady || !vm) {
      setLivebookStatus("Waiting for Linux VM...");
      renderLivebookLoader("Waiting for Linux VM", "Livebook will start automatically once Linux finishes booting.");
      appendLivebookLog("Waiting for guest Linux VM...");
      for (let i = 0; i < 300 && !vmReady; i++) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!vmReady || !vm) {
        throw new Error("Linux VM did not finish booting.");
      }
    }

    renderLivebookLoader(
      "Starting Livebook",
      "Mounting /opt/livebook lazily over HTTP Range and starting Livebook with preloaded Evision and Pythonx."
    );

    // 1. Lazily mount /dev/wdc -> /opt/livebook (zero bytes read until user opens Livebook!)
    if (!livebookMounted) {
      setLivebookStatus("Mounting /opt/livebook...");
      appendLivebookLog("Mounting /dev/wdc (livebook-opt.erofs) at /opt/livebook...");
      const mnt = await vm.exec(
        "sh",
        ["-c", "set -e; mkdir -p /opt/livebook; mountpoint -q /opt/livebook || mount -t erofs -o ro /dev/wdc /opt/livebook"],
        { user: "root" }
      );
      if ((mnt.exitCode ?? mnt.code) !== 0) {
        throw new Error(`Failed to mount /opt/livebook: ${mnt.stderr || mnt.stdout}`);
      }
      livebookMounted = true;
    }

    // 2. Register Service Worker + host bridge (once per VM lifecycle)
    if (!livebookBridge) {
      setLivebookStatus("Registering Service Worker...");
      appendLivebookLog(`Registering /sw.js (transport=${livebookTransport})...`);
      livebookBridge = createLivebookBridge({
        vm,
        port: 8080,
        iframePort: 8081,
        basePath: "/livebook",
        transport: livebookTransport,
        swUrl: "/sw.js",
        shimSourceUrl: "/bridge/ws_shim.js",
        onServerDown: () => ensureLivebookHealthy(),
      });
      await livebookBridge.registerServiceWorker();
      appendLivebookLog("Service Worker active on /livebook/*");
    } else {
      await livebookBridge.setTransport(livebookTransport);
    }

    // 3. Seed quickstart + 11 CV notebooks into persistent /workspace
    setLivebookStatus("Preparing /workspace notebooks...");
    await syncNotebooksToWorkspace();
    appendLivebookLog("Synced quickstart and CV notebooks into /workspace");

    // 4. Start /opt/livebook/bin/livebook-server under a setsid supervisor so it
    // survives full VM Suspend/Resume and auto-recovers if BEAM exits.
    setLivebookStatus("Booting Livebook server...");
    appendLivebookLog("Starting /opt/livebook/bin/livebook-server daemon on 127.0.0.1:8080...");
    const startToken = Symbol("livebook-start");
    livebookProc = startToken;
    await vm.exec("sh", ["-c", LIVEBOOK_STOP_CMD], { user: "root" }).catch(() => {});
    await launchLivebookSupervisor();

    // 5. Poll guest health endpoint via vm.fetch() until HTTP 200
    let ready = false;
    let lastLogLen = 0;
    for (let attempt = 0; attempt < 240; attempt++) {
      if (!vm || livebookProc !== startToken) {
        throw new Error("Livebook startup cancelled.");
      }
      try {
        const r = await vm.fetch("http://127.0.0.1:8080/public/health");
        if (r.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      if (attempt > 0 && attempt % 4 === 0) {
        try {
          const lr = await vm.exec("sh", ["-c", "cat /tmp/livebook.log 2>/dev/null || true"], { user: "root" });
          const txt = lr.stdout || "";
          if (txt.length > lastLogLen) {
            const delta = txt.slice(lastLogLen);
            lastLogLen = txt.length;
            for (const line of delta.split("\n")) {
              if (line.trim()) appendLivebookLog(line, false);
            }
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!ready) {
      throw new Error("Livebook did not respond on /public/health within 60 seconds.");
    }

    await vm.exec("sh", ["-c", PROTECT_BEAM_OOM_CMD], { user: "root" }).catch(() => {});
    livebookBootSec = ((performance.now() - t0) / 1000).toFixed(1);
    livebookState = "ready";
    appendLivebookLog(`Livebook ready in ${livebookBootSec} s.`);
    updateMachineStats();

    if (livebookRefs?.stageEl) {
      mountLivebookIframe(livebookPendingRoute || LIVEBOOK_QUICKSTART_ROUTE);
    }
  })().catch((err) => {
    livebookState = "error";
    livebookStartPromise = null;
    const msg = err?.message || String(err);
    setLivebookStatus("Failed to start");
    appendLivebookLog(`Error: ${msg}`, true);
    renderLivebookLoader("Could not start Livebook", msg, true);
  });

  return livebookStartPromise;
}

async function restartLivebook() {
  if (livebookRefs?.btnReload) livebookRefs.btnReload.disabled = true;
  if (livebookRefs?.btnHome) livebookRefs.btnHome.disabled = true;
  if (livebookRefs?.btnQuickstart) livebookRefs.btnQuickstart.disabled = true;
  setLivebookStatus("Restarting...");
  livebookLogLines = ["Stopping Livebook server..."];
  renderLivebookLoader("Restarting Livebook", "Stopping running sessions and starting a fresh Livebook server.");
  await stopLivebookServer();
  await ensureLivebookStarted(LIVEBOOK_QUICKSTART_ROUTE);
}

function openLivebookWindow(targetRoute = LIVEBOOK_QUICKSTART_ROUTE) {
  if (wm.windows.has("livebook")) {
    wm.focus("livebook");
    if (livebookState === "ready" && livebookRefs?.iframe && targetRoute) {
      const nextUrl = `/livebook${targetRoute.startsWith("/") ? targetRoute : "/" + targetRoute}`;
      if (targetRoute !== LIVEBOOK_QUICKSTART_ROUTE || !livebookRefs.iframe.src.includes("/sessions/")) {
        livebookRefs.iframe.src = nextUrl;
      }
    } else if (livebookState === "error") {
      ensureLivebookStarted(targetRoute);
    }
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "lb-body";

  const toolbar = document.createElement("div");
  toolbar.className = "lb-toolbar";

  const leftGrp = document.createElement("div");
  leftGrp.className = "lb-toolbar-group";

  const btnQuickstart = document.createElement("button");
  btnQuickstart.className = "btn sm";
  btnQuickstart.textContent = "Quickstart";
  btnQuickstart.title = "Open Evision and Pythonx Quickstart notebook";
  btnQuickstart.disabled = livebookState !== "ready";
  btnQuickstart.addEventListener("click", () => {
    if (livebookRefs?.iframe) livebookRefs.iframe.src = `/livebook${LIVEBOOK_QUICKSTART_ROUTE}`;
  });

  const btnHome = document.createElement("button");
  btnHome.className = "btn sm";
  btnHome.textContent = "Home";
  btnHome.disabled = livebookState !== "ready";
  btnHome.addEventListener("click", () => {
    if (livebookRefs?.iframe) livebookRefs.iframe.src = "/livebook/";
  });

  const btnReload = document.createElement("button");
  btnReload.className = "btn sm";
  btnReload.textContent = "Reload";
  btnReload.disabled = livebookState !== "ready";
  btnReload.addEventListener("click", () => {
    if (livebookRefs?.iframe) {
      try {
        livebookRefs.iframe.contentWindow?.location.reload();
      } catch {
        livebookRefs.iframe.src = livebookRefs.iframe.src;
      }
    }
  });

  const btnRestart = document.createElement("button");
  btnRestart.className = "btn sm";
  btnRestart.textContent = "Restart";
  btnRestart.title = "Restart the Livebook server inside Linux";
  btnRestart.addEventListener("click", () => restartLivebook());

  const statusEl = document.createElement("span");
  statusEl.className = "lb-status";
  statusEl.textContent = livebookState === "ready" ? (livebookBootSec ? `Ready, ${livebookBootSec} s` : "Ready") : "Starting...";

  leftGrp.appendChild(btnQuickstart);
  leftGrp.appendChild(btnHome);
  leftGrp.appendChild(btnReload);
  leftGrp.appendChild(btnRestart);
  leftGrp.appendChild(statusEl);

  const rightGrp = document.createElement("div");
  rightGrp.className = "lb-toolbar-group";

  const selectWrap = document.createElement("div");
  selectWrap.className = "lb-select-wrap";

  const transportSel = document.createElement("select");
  transportSel.className = "lb-select";
  transportSel.title = "LiveView transport mode";
  transportSel.innerHTML =
    `<option value="websocket">WebSocket</option>` +
    `<option value="longpoll">LongPoll</option>`;
  transportSel.value = livebookTransport;
  transportSel.addEventListener("change", async () => {
    livebookTransport = transportSel.value;
    localStorage.setItem("evision_livebook_transport", livebookTransport);
    if (livebookBridge) {
      await livebookBridge.setTransport(livebookTransport);
      if (livebookState === "ready" && livebookRefs?.stageEl) {
        mountLivebookIframe(LIVEBOOK_QUICKSTART_ROUTE);
      }
    }
  });

  const caret = document.createElement("span");
  caret.className = "lb-select-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.innerHTML = ICONS.min;

  selectWrap.appendChild(transportSel);
  selectWrap.appendChild(caret);
  rightGrp.appendChild(selectWrap);

  toolbar.appendChild(leftGrp);
  toolbar.appendChild(rightGrp);

  const stageEl = document.createElement("div");
  stageEl.className = "lb-stage";

  wrap.appendChild(toolbar);
  wrap.appendChild(stageEl);

  livebookRefs = {
    stageEl,
    statusEl,
    logEl: null,
    iframe: null,
    transportSel,
    btnReload,
    btnHome,
    btnQuickstart,
    btnRestart,
  };

  const stage = wm.getStageRect();
  wm.createWindow({
    id: "livebook",
    title: "Livebook",
    shortTitle: "Livebook",
    icon: ICONS.livebook,
    closable: true,
    w: Math.min(1040, Math.max(640, stage.w - 80)),
    h: Math.min(700, Math.max(460, stage.h - 48)),
    minW: 480,
    minH: 360,
    contentEl: wrap,
    onClose: () => {
      livebookRefs = null;
    },
  });

  if (livebookState === "ready" && livebookBridge) {
    mountLivebookIframe(targetRoute);
  } else if (livebookState === "starting") {
    livebookPendingRoute = targetRoute;
    renderLivebookLoader(
      "Starting Livebook",
      "Mounting /opt/livebook lazily over HTTP Range and starting Livebook with preloaded Evision and Pythonx."
    );
  } else {
    ensureLivebookStarted(targetRoute);
  }
}

// Focus Livebook desktop window when clicking inside its iframe
window.addEventListener("blur", () => {
  setTimeout(() => {
    if (livebookRefs?.iframe && document.activeElement === livebookRefs.iframe) {
      if (wm.windows.has("livebook") && wm.focusedId !== "livebook") {
        wm.focus("livebook");
      }
    }
  }, 0);
});

// ==========================================================================
// 4.7. Personal Drive & Files Window (8 GiB OPFS /home/user + /workspace)
// ==========================================================================
const PERL_LIST_DIR_SCRIPT =
  'my $d = $ARGV[0]; opendir(my $dh, $d) or exit 2; ' +
  'while (defined(my $n = readdir($dh))) { ' +
  'next if $n eq "." || $n eq ".."; ' +
  'next if $d eq "/home/user" && $n eq "lost+found"; ' +
  'my $p = $d eq "/" ? "/$n" : "$d/$n"; ' +
  'my @ls = lstat($p); next unless @ls; ' +
  'my @st = (-l $p) ? stat($p) : @ls; @st = @ls unless @st; ' +
  'my $t = (-d $p) ? "d" : "f"; ' +
  'my $sz = $st[7] || 0; my $mt = $st[9] || 0; ' +
  '(my $s = $n) =~ s/[\\t\\r\\n]/ /g; ' +
  'print "$t\\t$sz\\t$mt\\t$s\\n"; } closedir($dh);';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp|gif)$/i;
const CODE_EXT_RE = /\.(exs?|livemd|py|sh|json|toml|md|txt|ya?ml)$/i;

function normalizeGuestPath(p) {
  if (!p) return PERSONAL_DRIVE_ROOT;
  let clean = String(p).replace(/\/+/g, "/");
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1);
  if (clean === "/workspace/my-files" || clean === "/my-files") return PERSONAL_DRIVE_ROOT;
  if (clean.startsWith("/workspace/my-files/")) {
    return PERSONAL_DRIVE_ROOT + clean.slice("/workspace/my-files".length);
  }
  if (clean.startsWith("/my-files/")) {
    return PERSONAL_DRIVE_ROOT + clean.slice("/my-files".length);
  }
  return clean.startsWith("/") ? clean : `${PERSONAL_DRIVE_ROOT}/${clean}`;
}

function parentGuestPath(p) {
  const norm = normalizeGuestPath(p);
  if (norm === "/" || norm === PERSONAL_DRIVE_ROOT || norm === WORKSPACE_ROOT) return norm;
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  return norm.slice(0, idx);
}

function joinGuestPath(dir, name) {
  const base = normalizeGuestPath(dir);
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

function parsePersonalDfLine(line) {
  const m = String(line || "").match(/PERSONAL_OK\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%/);
  if (!m) return false;
  metrics.personalPersistent = true;
  metrics.personalTotalBytes = Number(m[1]) || 0;
  metrics.personalUsedBytes = Number(m[2]) || 0;
  metrics.personalAvailBytes = Number(m[3]) || 0;
  metrics.personalPct = Number(m[4]) || 0;
  metrics.personalStorageState = `${formatBytes(metrics.personalUsedBytes)} / ${formatBytes(metrics.personalTotalBytes)} (OPFS)`;
  return true;
}

async function refreshPersonalDriveStats() {
  if (!vm || !vmReady) return;
  try {
    const res = await vm.exec(
      "sh",
      [
        "-c",
        'if mountpoint -q /home/user; then echo "PERSONAL_OK $(df -B1 /home/user | awk \'NR==2{print $2,$3,$4,$5}\')"; else echo "PERSONAL_TMPFS"; fi',
      ],
      { user: "root" }
    );
    const out = (res.stdout || "").trim();
    if (!parsePersonalDfLine(out)) {
      metrics.personalPersistent = false;
      metrics.personalTotalBytes = 0;
      metrics.personalUsedBytes = 0;
      metrics.personalAvailBytes = 0;
      metrics.personalPct = 0;
      metrics.personalStorageState = "Memory (/home/user)";
    }
  } catch {}
  syncDesktopDriveIcon();
  syncFilesMeterUI();
  updateMachineStats();
}

function syncFilesMeterUI() {
  if (!filesRefs) return;
  if (metrics.personalPersistent && metrics.personalTotalBytes > 0) {
    const pct = Math.max(
      metrics.personalUsedBytes > 0 ? 1 : 0,
      Math.min(100, (metrics.personalUsedBytes / metrics.personalTotalBytes) * 100)
    );
    filesRefs.meterFillEl.style.width = `${pct.toFixed(1)}%`;
    filesRefs.meterTextEl.textContent = `${formatBytes(metrics.personalUsedBytes)} / ${formatBytes(metrics.personalTotalBytes)}, local OPFS`;
  } else if (vmReady) {
    filesRefs.meterFillEl.style.width = "0%";
    filesRefs.meterTextEl.textContent = "Memory storage (OPFS unavailable)";
  } else {
    filesRefs.meterFillEl.style.width = "0%";
    filesRefs.meterTextEl.textContent = "Mounting drive...";
  }
}

async function listGuestDirectory(dir) {
  if (!vm || !vmReady) return [];
  const res = await vm.exec("perl", ["-e", PERL_LIST_DIR_SCRIPT, "--", dir], { user: "root" });
  if ((res.exitCode ?? res.code) !== 0) {
    throw new Error((res.stderr || "Could not read directory").trim());
  }
  const entries = [];
  for (const line of (res.stdout || "").split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const [type, sizeStr, mtimeStr, ...rest] = parts;
    const name = rest.join("\t");
    entries.push({
      type,
      size: Number(sizeStr) || 0,
      mtime: Number(mtimeStr) || 0,
      name,
    });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "d" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return entries;
}

async function readGuestFileBytes(fullPath) {
  if (!vm || !vmReady) throw new Error("Linux VM is not ready.");
  const shmName = `ev_read_${Date.now()}_${++filesShmSeq}.bin`;
  const cp = await vm.exec("cp", ["--", fullPath, `/dev/shm/${shmName}`], { user: "root" });
  if ((cp.exitCode ?? cp.code) !== 0) {
    throw new Error((cp.stderr || "Failed to read file").trim());
  }
  try {
    const shmFile = await vm.shm.open(shmName);
    try {
      const data = await shmFile.read();
      return new Uint8Array(data);
    } finally {
      if (typeof shmFile.close === "function") {
        try { await shmFile.close(); } catch {}
      }
    }
  } finally {
    vm.exec("rm", ["-f", "--", `/dev/shm/${shmName}`], { user: "root" }).catch(() => {});
  }
}

async function writeGuestFileBytes(destPath, bytes) {
  if (!vm || !vmReady) throw new Error("Linux VM is not ready.");
  const shmName = `ev_up_${Date.now()}_${++filesShmSeq}.bin`;
  const shmFile = await vm.shm.create(shmName, bytes.length);
  try {
    const chunkSize = 2 * 1024 * 1024;
    for (let off = 0; off < bytes.length; off += chunkSize) {
      await shmFile.write(off, bytes.subarray(off, Math.min(bytes.length, off + chunkSize)));
    }
  } finally {
    if (typeof shmFile.close === "function") {
      try { await shmFile.close(); } catch {}
    }
  }
  try {
    const mv = await vm.exec("mv", ["-f", "--", `/dev/shm/${shmName}`, destPath], { user: "root" });
    if ((mv.exitCode ?? mv.code) !== 0) {
      throw new Error((mv.stderr || "Failed to save file").trim());
    }
  } finally {
    vm.exec("rm", ["-f", "--", `/dev/shm/${shmName}`], { user: "root" }).catch(() => {});
  }
}

async function uploadFilesToDir(fileList, targetDir) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  if (!vm || !vmReady) {
    showNoticeToast("Linux VM is starting", "Please wait until the drive finishes mounting.");
    return;
  }

  let saved = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const safeName = (file.name || "upload.bin").replace(/[\/\0]/g, "_").trim() || "upload.bin";
    const dest = joinGuestPath(targetDir, safeName);
    if (filesRefs) {
      filesRefs.statusEl.textContent = `Uploading ${safeName} (${i + 1}/${files.length}, ${formatBytes(file.size)})...`;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await writeGuestFileBytes(dest, bytes);
      saved += 1;
    } catch (err) {
      showNoticeToast(`Upload failed for ${safeName}`, err?.message || String(err), 5000);
    }
  }

  await vm.exec("sync", [], { user: "root" }).catch(() => {});
  await refreshPersonalDriveStats();
  await refreshFilesWindow();
  if (saved > 0) {
    showNoticeToast(
      "Files saved",
      `Saved ${saved} file${saved > 1 ? "s" : ""} to ${targetDir}.`,
      3200
    );
  }
}

async function exportPersonalDriveTar() {
  if (!vm || !vmReady) {
    showNoticeToast("Linux VM is starting", "Wait until the VM finishes booting before exporting your drive.");
    return;
  }
  if (filesRefs) filesRefs.statusEl.textContent = "Packing /home/user backup...";
  const shmName = `ev_exp_${Date.now()}_${++filesShmSeq}.tar.gz`;
  try {
    await vm.exec("sync", [], { user: "root" }).catch(() => {});
    const tar = await vm.exec(
      "tar",
      ["-czf", `/dev/shm/${shmName}`, "--exclude=lost+found", "-C", PERSONAL_DRIVE_ROOT, "."],
      { user: "root" }
    );
    if ((tar.exitCode ?? tar.code) !== 0) {
      throw new Error((tar.stderr || "Could not pack /home/user").trim());
    }
    let bytes;
    const shmFile = await vm.shm.open(shmName);
    try {
      bytes = new Uint8Array(await shmFile.read());
    } finally {
      if (typeof shmFile.close === "function") {
        try { await shmFile.close(); } catch {}
      }
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const filename = `evision-drive-${stamp}.tar.gz`;
    const blob = new Blob([bytes], { type: "application/gzip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (filesRefs) filesRefs.statusEl.textContent = `Exported ${filename} (${formatBytes(bytes.length)})`;
    showNoticeToast("Personal drive exported", `Downloaded ${filename} (${formatBytes(bytes.length)}).`, 4000);
  } catch (err) {
    showNoticeToast("Export failed", err?.message || String(err), 5000);
    if (filesRefs) filesRefs.statusEl.textContent = "Export failed";
  } finally {
    vm.exec("rm", ["-f", "--", `/dev/shm/${shmName}`], { user: "root" }).catch(() => {});
  }
}

async function importPersonalDriveTar(file) {
  if (!file) return;
  if (!vm || !vmReady) {
    showNoticeToast("Linux VM is starting", "Wait until the VM finishes booting before importing a backup.");
    return;
  }
  if (filesRefs) filesRefs.statusEl.textContent = `Importing ${file.name}...`;
  const shmName = `ev_imp_${Date.now()}_${++filesShmSeq}.tar.gz`;
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    const shmFile = await vm.shm.create(shmName, data.length);
    try {
      const chunk = 2 * 1024 * 1024;
      for (let off = 0; off < data.length; off += chunk) {
        await shmFile.write(off, data.subarray(off, Math.min(data.length, off + chunk)));
      }
    } finally {
      if (typeof shmFile.close === "function") {
        try { await shmFile.close(); } catch {}
      }
    }
    const ex = await vm.exec("tar", ["-xzf", `/dev/shm/${shmName}`, "-C", PERSONAL_DRIVE_ROOT], { user: "root" });
    if ((ex.exitCode ?? ex.code) !== 0) {
      throw new Error((ex.stderr || "Could not extract backup archive").trim());
    }
    await vm.exec("sync", [], { user: "root" }).catch(() => {});
    await refreshPersonalDriveStats();
    if (filesRefs) await refreshFilesWindow();
    showNoticeToast("Backup restored", `Extracted ${file.name} into /home/user.`, 4200);
  } catch (err) {
    showNoticeToast("Import failed", err?.message || String(err), 5500);
    if (filesRefs) filesRefs.statusEl.textContent = "Import failed";
  } finally {
    vm.exec("rm", ["-f", "--", `/dev/shm/${shmName}`], { user: "root" }).catch(() => {});
  }
}

async function wipePersonalDrive() {
  if (!hasOpfsLock) {
    showNoticeToast(
      "Drive locked by another tab",
      "Close the other evision.app tab and reload before wiping the persistent personal drive.",
      6000
    );
    return;
  }
  clearSuspendedToast();
  setStatus("busy", "Wiping personal drive...");
  vmReady = false;
  vmSuspended = false;
  if (pgRunBtn) pgRunBtn.disabled = true;

  await clearVmSession();
  try { livebookProc?.kill?.(); } catch {}
  try { livebookBridge?.destroy?.(); } catch {}
  livebookProc = null;
  livebookBridge = null;
  livebookState = "idle";
  livebookStartPromise = null;
  livebookRecoverPromise = null;
  livebookMounted = false;
  livebookNotebooksSynced = false;
  livebookBootSec = null;
  if (wm.windows.has("livebook")) wm.close("livebook");

  try { vm?.stop?.(); } catch {}
  vm = null;
  daemon = null;
  daemonWriter = null;
  pendingEvals.clear();
  evalBusy = false;

  try {
    await resetDataDisk({ name: "evision_personal_drive", backend: "opfs" });
  } catch (err) {
    console.warn("[resetDataDisk evision_personal_drive]", err);
  }
  configuredDriveGiB = 8;
  localStorage.setItem("evision_drive_gib", "8");

  for (const tw of terminalWindows.values()) {
    for (const tab of tw.tabs) {
      tab.shell = null;
      tab.connected = false;
      tab.term.clear();
    }
  }
  showNoticeToast("Personal drive wiped", "Reset /home/user OPFS drive cleanly. Rebooting...", 4500);
  await bootVM({ fresh: true });
}

async function downloadGuestFile(fullPath, fileName) {
  if (!vm || !vmReady) return;
  if (filesRefs) filesRefs.statusEl.textContent = `Preparing ${fileName}...`;
  try {
    const bytes = await readGuestFileBytes(fullPath);
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (filesRefs) filesRefs.statusEl.textContent = `Downloaded ${fileName} (${formatBytes(bytes.length)})`;
  } catch (err) {
    showNoticeToast("Download failed", err?.message || String(err), 5000);
    if (filesRefs) filesRefs.statusEl.textContent = "Download failed";
  }
}

async function openGuestFileEntry(entry, fullPath) {
  if (entry.type === "d") {
    filesCurrentDir = normalizeGuestPath(fullPath);
    await refreshFilesWindow();
    return;
  }

  if (IMAGE_EXT_RE.test(entry.name)) {
    if (entry.size > 32 * 1024 * 1024) {
      await downloadGuestFile(fullPath, entry.name);
      return;
    }
    if (filesRefs) filesRefs.statusEl.textContent = `Opening ${entry.name}...`;
    try {
      const bytes = await readGuestFileBytes(fullPath);
      const mime = sniffImageMime(bytes);
      await showImshowWindow({ title: entry.name, bytes, mime, shape: "", matType: "" });
      if (filesRefs) filesRefs.statusEl.textContent = `Opened ${entry.name}`;
    } catch (err) {
      showNoticeToast("Could not open image", err?.message || String(err), 5000);
    }
    return;
  }

  if (entry.name.toLowerCase().endsWith(".livemd")) {
    openLivebookWindow(`/open?path=${encodeURIComponent(fullPath)}`);
    return;
  }

  if (/\.(exs?)$/i.test(entry.name) && entry.size <= 2 * 1024 * 1024) {
    try {
      const bytes = await readGuestFileBytes(fullPath);
      const text = new TextDecoder().decode(bytes);
      openPlaygroundWindow(text, entry.name);
    } catch (err) {
      showNoticeToast("Could not open file", err?.message || String(err), 5000);
    }
    return;
  }

  await downloadGuestFile(fullPath, entry.name);
}

function hideFilesInlineBar() {
  if (!filesRefs) return;
  filesRefs.inlineBar.className = "files-inline-bar";
  filesRefs.inlineBar.innerHTML = "";
}

function showNewFolderBar() {
  if (!filesRefs || !vmReady) return;
  const bar = filesRefs.inlineBar;
  bar.className = "files-inline-bar open";
  bar.innerHTML = "";

  const label = document.createElement("span");
  label.style.fontWeight = "600";
  label.textContent = "New folder:";

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "folder-name";

  const btnCreate = document.createElement("button");
  btnCreate.className = "btn primary sm";
  btnCreate.textContent = "Create";

  const btnCancel = document.createElement("button");
  btnCancel.className = "btn subtle sm";
  btnCancel.textContent = "Cancel";

  const submit = async () => {
    const raw = input.value.trim();
    if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\0")) {
      input.focus();
      return;
    }
    const target = joinGuestPath(filesCurrentDir, raw);
    hideFilesInlineBar();
    const res = await vm.exec("mkdir", ["-p", "--", target], { user: "root" });
    if ((res.exitCode ?? res.code) !== 0) {
      showNoticeToast("Could not create folder", (res.stderr || "Permission denied").trim(), 4500);
    } else {
      await vm.exec("sync", [], { user: "root" }).catch(() => {});
    }
    await refreshPersonalDriveStats();
    await refreshFilesWindow();
  };

  btnCreate.addEventListener("click", submit);
  btnCancel.addEventListener("click", hideFilesInlineBar);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
    else if (e.key === "Escape") hideFilesInlineBar();
  });

  bar.appendChild(label);
  bar.appendChild(input);
  bar.appendChild(btnCreate);
  bar.appendChild(btnCancel);
  input.focus();
}

function showDeleteConfirmBar(entry, fullPath) {
  if (!filesRefs || !vmReady) return;
  if (fullPath === "/" || fullPath === PERSONAL_DRIVE_ROOT || fullPath === WORKSPACE_ROOT) return;

  const bar = filesRefs.inlineBar;
  bar.className = "files-inline-bar open danger";
  bar.innerHTML = "";

  const msg = document.createElement("span");
  msg.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  msg.textContent = `Delete ${entry.type === "d" ? "folder" : "file"} "${entry.name}"?`;

  const btnDel = document.createElement("button");
  btnDel.className = "btn sm";
  btnDel.style.cssText = "background:var(--red);border-color:var(--red);color:#fff;font-weight:600;";
  btnDel.textContent = "Delete";

  const btnCancel = document.createElement("button");
  btnCancel.className = "btn subtle sm";
  btnCancel.textContent = "Cancel";

  btnDel.addEventListener("click", async () => {
    hideFilesInlineBar();
    const res = await vm.exec("rm", ["-rf", "--", fullPath], { user: "root" });
    if ((res.exitCode ?? res.code) !== 0) {
      showNoticeToast("Delete failed", (res.stderr || "Could not delete item").trim(), 4500);
    } else {
      await vm.exec("sync", [], { user: "root" }).catch(() => {});
    }
    await refreshPersonalDriveStats();
    await refreshFilesWindow();
  });
  btnCancel.addEventListener("click", hideFilesInlineBar);

  bar.appendChild(msg);
  bar.appendChild(btnDel);
  bar.appendChild(btnCancel);
}

function renderFilesBreadcrumbs() {
  if (!filesRefs) return;
  const dir = normalizeGuestPath(filesCurrentDir);
  const inDrive = dir === PERSONAL_DRIVE_ROOT || dir.startsWith(PERSONAL_DRIVE_ROOT + "/");
  const inWorkspace = dir === WORKSPACE_ROOT || dir.startsWith(WORKSPACE_ROOT + "/");

  filesRefs.btnRootDrive.classList.toggle("active", inDrive);
  filesRefs.btnRootWorkspace.classList.toggle("active", inWorkspace);
  filesRefs.btnUp.disabled = dir === PERSONAL_DRIVE_ROOT || dir === WORKSPACE_ROOT || dir === "/";
  filesRefs.dropHintEl.textContent = `Drop files to save into ${dir}`;

  const crumbsEl = filesRefs.crumbsEl;
  crumbsEl.innerHTML = "";

  let baseRoot = "/";
  let baseLabel = "/";
  let rel = dir.slice(1);
  if (inDrive) {
    baseRoot = PERSONAL_DRIVE_ROOT;
    baseLabel = "My Drive";
    rel = dir.slice(PERSONAL_DRIVE_ROOT.length).replace(/^\/+/, "");
  } else if (inWorkspace) {
    baseRoot = WORKSPACE_ROOT;
    baseLabel = "Workspace";
    rel = dir.slice(WORKSPACE_ROOT.length).replace(/^\/+/, "");
  }

  const segs = rel ? rel.split("/").filter(Boolean) : [];
  const makeCrumb = (label, targetPath, isCurrent) => {
    const b = document.createElement("button");
    b.className = "files-crumb" + (isCurrent ? " current" : "");
    b.type = "button";
    b.textContent = label;
    b.title = targetPath;
    b.addEventListener("click", () => {
      filesCurrentDir = targetPath;
      hideFilesInlineBar();
      refreshFilesWindow();
    });
    return b;
  };

  crumbsEl.appendChild(makeCrumb(baseLabel, baseRoot, segs.length === 0));
  let acc = baseRoot;
  segs.forEach((seg, idx) => {
    const sep = document.createElement("span");
    sep.className = "files-crumb-sep";
    sep.textContent = "/";
    crumbsEl.appendChild(sep);
    acc = joinGuestPath(acc, seg);
    crumbsEl.appendChild(makeCrumb(seg, acc, idx === segs.length - 1));
  });
}

async function refreshFilesWindow() {
  if (!filesRefs) return;
  const dir = normalizeGuestPath(filesCurrentDir);
  filesCurrentDir = dir;
  renderFilesBreadcrumbs();
  syncFilesMeterUI();

  if (!vm || !vmReady) {
    filesRefs.stageEl.innerHTML = `
      <div class="files-empty">
        <div class="files-empty-ico">${ICONS.driveLarge}</div>
        <h3>Mounting personal drive</h3>
        <p>Waiting for Linux to finish mounting your ${configuredDriveGiB} GiB local OPFS drive at /home/user.</p>
      </div>
    `;
    filesRefs.statusEl.textContent = "Waiting for VM...";
    return;
  }

  let entries;
  try {
    entries = await listGuestDirectory(dir);
  } catch (err) {
    filesRefs.stageEl.innerHTML = `
      <div class="files-empty">
        <h3>Could not open ${escapeHtml(dir)}</h3>
        <p>${escapeHtml(err?.message || String(err))}</p>
      </div>
    `;
    filesRefs.statusEl.textContent = "Error reading directory";
    return;
  }

  if (!entries.length) {
    const isPersonal = dir === PERSONAL_DRIVE_ROOT || dir.startsWith(PERSONAL_DRIVE_ROOT + "/");
    filesRefs.stageEl.innerHTML = `
      <div class="files-empty">
        <div class="files-empty-ico">${ICONS.driveLarge}</div>
        <h3>${isPersonal ? "Your personal drive is empty" : "This folder is empty"}</h3>
        <p>${
          isPersonal
            ? `Drop files here or click Upload. Everything in /home/user is saved locally in your browser (${configuredDriveGiB} GiB sparse OPFS) and persists across reloads and system updates.`
            : "Drop files here or click Upload to add files to this directory."
        }</p>
        <button class="btn primary sm" id="files-empty-upload">${ICONS.upload}<span>Upload Files</span></button>
      </div>
    `;
    filesRefs.stageEl.querySelector("#files-empty-upload")?.addEventListener("click", () => {
      filesRefs?.uploadInput?.click();
    });
    filesRefs.statusEl.textContent = "0 items";
    return;
  }

  const table = document.createElement("table");
  table.className = "files-table";
  table.innerHTML = `
    <thead>
      <tr>
        <th>Name</th>
        <th style="width:92px;">Size</th>
        <th class="files-date-col" style="width:128px;">Modified</th>
        <th style="width:98px;text-align:right;">Actions</th>
      </tr>
    </thead>
  `;
  const tbody = document.createElement("tbody");

  for (const entry of entries) {
    const fullPath = joinGuestPath(dir, entry.name);
    const tr = document.createElement("tr");
    tr.className = "files-row";

    let icoHtml = ICONS.file;
    let icoClass = "files-ico";
    if (entry.type === "d") {
      icoHtml = ICONS.folder;
      icoClass = "files-ico dir";
    } else if (IMAGE_EXT_RE.test(entry.name)) {
      icoHtml = ICONS.image;
      icoClass = "files-ico img";
    } else if (CODE_EXT_RE.test(entry.name)) {
      icoHtml = ICONS.code;
      icoClass = "files-ico code";
    }

    const tdName = document.createElement("td");
    tdName.innerHTML =
      `<div class="files-name-cell">` +
      `<span class="${icoClass}">${icoHtml}</span>` +
      `<span class="files-name-text" title="${escapeHtml(fullPath)}">${escapeHtml(entry.name)}</span>` +
      `</div>`;

    const tdSize = document.createElement("td");
    tdSize.className = "files-size-cell";
    tdSize.textContent = entry.type === "d" ? "Folder" : formatBytes(entry.size);

    const tdDate = document.createElement("td");
    tdDate.className = "files-date-cell files-date-col";
    tdDate.textContent = formatShortDate(entry.mtime);

    const tdActions = document.createElement("td");
    tdActions.className = "files-actions-cell";
    const btnGrp = document.createElement("div");
    btnGrp.className = "files-row-btns";

    const btnCopy = document.createElement("button");
    btnCopy.className = "files-row-btn";
    btnCopy.type = "button";
    btnCopy.title = `Copy path (${fullPath})`;
    btnCopy.innerHTML = ICONS.copy;
    btnCopy.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(fullPath);
        if (filesRefs) filesRefs.statusEl.textContent = `Copied ${fullPath}`;
      } catch {}
    });
    btnGrp.appendChild(btnCopy);

    if (entry.type !== "d" && entry.name.toLowerCase().endsWith(".livemd")) {
      const btnPreview = document.createElement("button");
      btnPreview.className = "files-row-btn";
      btnPreview.type = "button";
      btnPreview.title = `Preview ${entry.name} in Notebooks`;
      btnPreview.innerHTML = ICONS.book;
      btnPreview.addEventListener("click", async (e) => {
        e.stopPropagation();
        try {
          const bytes = await readGuestFileBytes(fullPath);
          const text = new TextDecoder().decode(bytes);
          openLocalLivemdDraft(entry.name, text, fullPath);
        } catch (err) {
          showNoticeToast("Could not preview notebook", err?.message || String(err), 4500);
        }
      });
      btnGrp.appendChild(btnPreview);
    }

    if (entry.type !== "d") {
      const btnDl = document.createElement("button");
      btnDl.className = "files-row-btn";
      btnDl.type = "button";
      btnDl.title = `Download ${entry.name}`;
      btnDl.innerHTML = ICONS.download;
      btnDl.addEventListener("click", (e) => {
        e.stopPropagation();
        downloadGuestFile(fullPath, entry.name);
      });
      btnGrp.appendChild(btnDl);
    }

    const btnDel = document.createElement("button");
    btnDel.className = "files-row-btn danger";
    btnDel.type = "button";
    btnDel.title = `Delete ${entry.name}`;
    btnDel.innerHTML = ICONS.trash;
    btnDel.addEventListener("click", (e) => {
      e.stopPropagation();
      showDeleteConfirmBar(entry, fullPath);
    });
    btnGrp.appendChild(btnDel);

    tdActions.appendChild(btnGrp);
    tr.appendChild(tdName);
    tr.appendChild(tdSize);
    tr.appendChild(tdDate);
    tr.appendChild(tdActions);

    tr.addEventListener("dblclick", () => openGuestFileEntry(entry, fullPath));
    tr.addEventListener("click", () => {
      if (wm.isMobile()) openGuestFileEntry(entry, fullPath);
    });

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  filesRefs.stageEl.innerHTML = "";
  filesRefs.stageEl.appendChild(table);
  filesRefs.statusEl.textContent = `${entries.length} item${entries.length === 1 ? "" : "s"}`;
}

function openFilesWindow(initialDir = null) {
  if (initialDir) {
    filesCurrentDir = normalizeGuestPath(initialDir);
  }
  if (wm.windows.has("files")) {
    wm.focus("files");
    refreshPersonalDriveStats();
    refreshFilesWindow();
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "files-body";

  const toolbar = document.createElement("div");
  toolbar.className = "files-toolbar";

  const roots = document.createElement("div");
  roots.className = "files-roots";

  const btnRootDrive = document.createElement("button");
  btnRootDrive.className = "files-root-btn";
  btnRootDrive.type = "button";
  btnRootDrive.innerHTML = `${ICONS.drive}<span>My Drive</span>`;
  btnRootDrive.title = `Personal ${configuredDriveGiB} GiB OPFS partition (/home/user)`;
  btnRootDrive.addEventListener("click", () => {
    filesCurrentDir = PERSONAL_DRIVE_ROOT;
    hideFilesInlineBar();
    refreshFilesWindow();
  });

  const btnRootWorkspace = document.createElement("button");
  btnRootWorkspace.className = "files-root-btn";
  btnRootWorkspace.type = "button";
  btnRootWorkspace.innerHTML = `${ICONS.folder}<span>Workspace</span>`;
  btnRootWorkspace.title = "System & tutorial workspace (/workspace)";
  btnRootWorkspace.addEventListener("click", () => {
    filesCurrentDir = WORKSPACE_ROOT;
    hideFilesInlineBar();
    refreshFilesWindow();
  });

  roots.appendChild(btnRootDrive);
  roots.appendChild(btnRootWorkspace);

  const actions = document.createElement("div");
  actions.className = "files-actions";

  const uploadInput = document.createElement("input");
  uploadInput.type = "file";
  uploadInput.multiple = true;
  uploadInput.style.display = "none";
  uploadInput.addEventListener("change", () => {
    if (uploadInput.files?.length) {
      uploadFilesToDir(uploadInput.files, filesCurrentDir);
      uploadInput.value = "";
    }
  });

  const btnUpload = document.createElement("button");
  btnUpload.className = "btn primary sm";
  btnUpload.type = "button";
  btnUpload.innerHTML = `${ICONS.upload}<span>Upload</span>`;
  btnUpload.addEventListener("click", () => uploadInput.click());

  const btnNewFolder = document.createElement("button");
  btnNewFolder.className = "btn sm";
  btnNewFolder.type = "button";
  btnNewFolder.innerHTML = `${ICONS.folderPlus}<span>New Folder</span>`;
  btnNewFolder.addEventListener("click", () => showNewFolderBar());

  const importTarInput = document.createElement("input");
  importTarInput.type = "file";
  importTarInput.accept = ".gz,.tgz";
  importTarInput.style.display = "none";
  importTarInput.addEventListener("change", () => {
    const f = importTarInput.files?.[0];
    if (f) {
      importPersonalDriveTar(f);
      importTarInput.value = "";
    }
  });

  const btnExportDrive = document.createElement("button");
  btnExportDrive.className = "btn sm";
  btnExportDrive.type = "button";
  btnExportDrive.title = "Export /home/user as .tar.gz backup";
  btnExportDrive.innerHTML = `${ICONS.download}<span>Export</span>`;
  btnExportDrive.addEventListener("click", () => exportPersonalDriveTar());

  const btnImportDrive = document.createElement("button");
  btnImportDrive.className = "btn sm";
  btnImportDrive.type = "button";
  btnImportDrive.title = "Restore a .tar.gz backup into /home/user";
  btnImportDrive.innerHTML = `${ICONS.upload}<span>Import</span>`;
  btnImportDrive.addEventListener("click", () => importTarInput.click());

  const btnRefresh = document.createElement("button");
  btnRefresh.className = "btn sm";
  btnRefresh.type = "button";
  btnRefresh.title = "Refresh directory";
  btnRefresh.innerHTML = ICONS.refresh;
  btnRefresh.addEventListener("click", () => {
    refreshPersonalDriveStats();
    refreshFilesWindow();
  });

  actions.appendChild(uploadInput);
  actions.appendChild(importTarInput);
  actions.appendChild(btnUpload);
  actions.appendChild(btnNewFolder);
  actions.appendChild(btnExportDrive);
  actions.appendChild(btnImportDrive);
  actions.appendChild(btnRefresh);

  toolbar.appendChild(roots);
  toolbar.appendChild(actions);

  const pathbar = document.createElement("div");
  pathbar.className = "files-pathbar";

  const btnUp = document.createElement("button");
  btnUp.className = "btn sm";
  btnUp.type = "button";
  btnUp.title = "Go to parent folder";
  btnUp.innerHTML = ICONS.arrowUp;
  btnUp.addEventListener("click", () => {
    filesCurrentDir = parentGuestPath(filesCurrentDir);
    hideFilesInlineBar();
    refreshFilesWindow();
  });

  const crumbsEl = document.createElement("div");
  crumbsEl.className = "files-crumbs";

  pathbar.appendChild(btnUp);
  pathbar.appendChild(crumbsEl);

  const inlineBar = document.createElement("div");
  inlineBar.className = "files-inline-bar";

  const stageEl = document.createElement("div");
  stageEl.className = "files-stage";

  const dropOverlay = document.createElement("div");
  dropOverlay.className = "files-drop-overlay";
  const dropHintEl = document.createElement("span");
  dropHintEl.textContent = `Drop files to save into ${filesCurrentDir}`;
  dropOverlay.innerHTML = ICONS.upload;
  dropOverlay.appendChild(dropHintEl);

  // Drag-and-drop upload onto Files window
  let dragDepth = 0;
  wrap.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth += 1;
    wrap.classList.add("drag-over");
  });
  wrap.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  wrap.addEventListener("dragleave", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) wrap.classList.remove("drag-over");
  });
  wrap.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    wrap.classList.remove("drag-over");
    if (e.dataTransfer?.files?.length) {
      uploadFilesToDir(e.dataTransfer.files, filesCurrentDir);
    }
  });

  wrap.appendChild(toolbar);
  wrap.appendChild(pathbar);
  wrap.appendChild(inlineBar);
  wrap.appendChild(stageEl);
  wrap.appendChild(dropOverlay);

  const footer = document.createElement("div");
  const statusEl = document.createElement("span");
  statusEl.textContent = "Loading...";

  const meterWrap = document.createElement("div");
  meterWrap.className = "files-meter-wrap";
  const meter = document.createElement("div");
  meter.className = "files-meter";
  const meterFillEl = document.createElement("div");
  meterFillEl.className = "files-meter-fill";
  meter.appendChild(meterFillEl);
  const meterTextEl = document.createElement("span");
  meterTextEl.textContent = "8 GiB OPFS";
  meterWrap.appendChild(meter);
  meterWrap.appendChild(meterTextEl);

  footer.appendChild(statusEl);
  footer.appendChild(meterWrap);

  filesRefs = {
    btnRootDrive,
    btnRootWorkspace,
    btnUp,
    crumbsEl,
    inlineBar,
    stageEl,
    statusEl,
    meterFillEl,
    meterTextEl,
    dropHintEl,
    uploadInput,
  };

  wm.createWindow({
    id: "files",
    title: "Files",
    shortTitle: "Files",
    icon: ICONS.folder,
    closable: true,
    w: 680,
    h: 500,
    minW: 400,
    minH: 320,
    contentEl: wrap,
    footerEl: footer,
    onClose: () => {
      filesRefs = null;
    },
  });

  refreshPersonalDriveStats();
  refreshFilesWindow();
}

// ==========================================================================
// 4.8. Desktop UI State, Floating Toasts & Non-Intrusive Update Checks
// ==========================================================================
function ensureToastStack() {
  if (!toastStackEl) {
    toastStackEl = document.createElement("div");
    toastStackEl.className = "toast-stack";
    document.body.appendChild(toastStackEl);
  }
  return toastStackEl;
}

function showNoticeToast(title, desc, durationMs = 4500) {
  const stack = ensureToastStack();
  const card = document.createElement("div");
  card.className = "toast-card";
  card.innerHTML =
    `<div class="toast-title"><span>${escapeHtml(title)}</span></div>` +
    (desc ? `<div class="toast-desc">${escapeHtml(desc)}</div>` : "");
  stack.appendChild(card);
  setTimeout(() => card.remove(), durationMs);
}

function clearSuspendedToast() {
  if (suspendedToastEl) {
    suspendedToastEl.remove();
    suspendedToastEl = null;
  }
}

function showSuspendedToast(meta) {
  clearSuspendedToast();
  const stack = ensureToastStack();
  const card = document.createElement("div");
  card.className = "toast-card accent";
  const mb = meta?.bytes ? `${(meta.bytes / (1024 * 1024)).toFixed(1)} MB` : "";
  card.innerHTML = `
    <div class="toast-title">
      <span>Session suspended</span>
      ${mb ? `<span class="toast-badge">${escapeHtml(mb)}</span>` : ""}
    </div>
    <div class="toast-desc">
      VM state saved locally. You can close this tab and return later, or resume right now.
    </div>
    <div class="toast-actions">
      <button class="btn subtle sm" id="toast-btn-fresh">Fresh Boot</button>
      <button class="btn primary sm" id="toast-btn-resume">Resume</button>
    </div>
  `;
  card.querySelector("#toast-btn-resume").addEventListener("click", () => {
    clearSuspendedToast();
    bootVM({ fresh: false });
  });
  card.querySelector("#toast-btn-fresh").addEventListener("click", async () => {
    clearSuspendedToast();
    await clearVmSession();
    bootVM({ fresh: true });
  });
  stack.appendChild(card);
  suspendedToastEl = card;
}

function dismissUpdateToast() {
  if (updateToastEl) {
    updateToastEl.remove();
    updateToastEl = null;
  }
}

function showUpdateToast({ targetLabel, latestManifest, latestAppVersion, notes }) {
  if (dismissedUpdateKey === targetLabel) return;
  dismissUpdateToast();
  const stack = ensureToastStack();
  const card = document.createElement("div");
  card.className = "toast-card accent";
  card.innerHTML = `
    <div class="toast-title">
      <span>Update available</span>
      <span class="toast-badge">${escapeHtml(targetLabel)}</span>
    </div>
    <div class="toast-desc">
      ${escapeHtml(notes || "A newer system release is available.")} Your /workspace and /home/user files stay intact.
    </div>
    <div class="toast-actions">
      <button class="btn subtle sm" id="toast-btn-later">Later</button>
      <button class="btn primary sm" id="toast-btn-update">Update & Reload</button>
    </div>
  `;
  card.querySelector("#toast-btn-later").addEventListener("click", () => {
    dismissedUpdateKey = targetLabel;
    dismissUpdateToast();
  });
  card.querySelector("#toast-btn-update").addEventListener("click", async () => {
    const btn = card.querySelector("#toast-btn-update");
    btn.disabled = true;
    btn.textContent = "Updating...";
    await applyUpdateAndReload(latestManifest, latestAppVersion);
  });
  stack.appendChild(card);
  updateToastEl = card;
}

function getCurrentLivebookRoute() {
  try {
    const loc = livebookRefs?.iframe?.contentWindow?.location;
    if (loc && loc.pathname && loc.pathname.startsWith("/livebook")) {
      const rel = loc.pathname.slice("/livebook".length) || "/";
      return rel + (loc.search || "");
    }
  } catch {}
  return livebookPendingRoute || LIVEBOOK_QUICKSTART_ROUTE;
}

function captureUiState() {
  return {
    notebookId: currentNotebookId,
    playgroundOpen: wm.windows.has("playground"),
    playgroundCode: pgEditor ? pgEditor.value : restoredUiState?.playgroundCode || null,
    playgroundTitle: pgDefaultTitle,
    livebookOpen: wm.windows.has("livebook"),
    livebookRoute: getCurrentLivebookRoute(),
    livebookRunning: livebookState === "ready",
    filesOpen: wm.windows.has("files"),
    filesDir: filesCurrentDir,
  };
}

function persistDesktopState() {
  const st = captureUiState();
  restoredUiState = st;
  saveUiState(st);
  return st;
}

async function applyUpdateAndReload(latestManifest) {
  persistDesktopState();
  if (vm && vmReady) {
    try {
      await vm.exec("sync", [], { user: "root" });
    } catch {}
  }
  await clearVmSession();
  if (latestManifest) {
    setPinnedManifest(latestManifest);
  }
  setFreshBootOnce();
  location.reload();
}

function manifestHasNewerImages(latest, current) {
  if (!latest || !current) return false;
  if (latest.version !== current.version) return true;
  for (const k of ["debian", "evision", "livebook"]) {
    const a = latest.images?.[k];
    const b = current.images?.[k];
    if (!a || !b) continue;
    if (a.sha256 && b.sha256 && a.sha256 !== b.sha256) return true;
    if (a.url && b.url && a.url !== b.url) return true;
  }
  return false;
}

async function checkForUpdatesNow(manual = false) {
  const now = Date.now();
  if (!manual && now - lastUpdateCheckAt < 120_000) return;
  lastUpdateCheckAt = now;

  const [latestManifest, latestApp] = await Promise.all([
    fetchImageManifest(RUNTIME_CONFIG.manifestUrl),
    fetchAppVersion(),
  ]);

  const imgChanged = Boolean(latestManifest && !activeManifest?.fallback && manifestHasNewerImages(latestManifest, activeManifest));
  const appChanged = Boolean(appVersionLoaded && latestApp?.appVersion && runningAppVersion && latestApp.appVersion !== runningAppVersion);

  if (imgChanged || appChanged) {
    const ver = (imgChanged ? latestManifest?.version : latestApp?.appVersion) || latestApp?.appVersion || "new";
    if (manual) dismissedUpdateKey = null;
    showUpdateToast({
      targetLabel: `v${ver}`,
      latestManifest: latestManifest || activeManifest,
      latestAppVersion: latestApp?.appVersion || runningAppVersion,
      notes: imgChanged
        ? latestManifest?.notes || "A newer system release is available."
        : "A newer version of Evision Playground is ready.",
    });
  } else if (manual) {
    showNoticeToast("Up to date", `Running version ${runningAppVersion || activeManifest?.version}.`);
  }
}

function startBackgroundMaintenance() {
  if (!periodicSaveTimer) {
    periodicSaveTimer = setInterval(() => {
      persistDesktopState();
      if (vm && vmReady && !vmSuspended && !suspendInProgress) {
        vm.exec("sync", [], { user: "root" }).catch(() => {});
      }
    }, 30_000);
  }
  if (!periodicUpdateTimer) {
    periodicUpdateTimer = setInterval(() => checkForUpdatesNow(false), 15 * 60 * 1000);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // Keep CPU/GPU running in background, just persist UI state and flush /data
    persistDesktopState();
    if (vm && vmReady && !vmSuspended && !suspendInProgress) {
      vm.exec("sync", [], { user: "root" }).catch(() => {});
    }
  } else if (document.visibilityState === "visible") {
    checkForUpdatesNow(false);
  }
});

async function clearSystemCaches() {
  if (!vm || !vmReady) return;
  const res = await vm.exec(
    "sh",
    [
      "-c",
      "rm -rf /data/mix/* /data/hex/* /data/cache/* && mkdir -p /data/mix /data/hex /data/cache/pythonx && sync",
    ],
    { user: "root" }
  );
  if ((res.exitCode ?? res.code) === 0) {
    showNoticeToast("Caches cleared", "Mix, Hex, and Pythonx caches in /data were cleared. /home/user is untouched.");
    await refreshPersonalDriveStats();
  } else {
    showNoticeToast("Could not clear caches", (res.stderr || "Unexpected error").trim(), 5000);
  }
}

// ==========================================================================
// 5. Machine & Desktop Settings Window
// ==========================================================================
function openMachineWindow() {
  if (wm.windows.has("machine")) {
    wm.focus("machine");
    refreshPersonalDriveStats();
    updateMachineStats();
    return;
  }

  const body = document.createElement("div");
  body.className = "machine-body";

  body.innerHTML = `
    <div>
      <div style="font-size:16px;font-weight:700;margin-bottom:3px;">Machine & Desktop</div>
      <div style="font-size:12.5px;color:var(--muted);">
        WebAssembly aarch64 Linux telemetry, OPFS storage partitions, WebGPU Vulkan bridge, and Wisp networking.
      </div>
    </div>

    <div class="machine-grid">
      <div class="stat-box"><div class="k">Guest CPUs</div><div class="v" id="ms-cpus">-</div></div>
      <div class="stat-box"><div class="k">Runtime</div><div class="v" id="ms-rt">OTP ${metrics.otp}, Elixir ${metrics.elixir}</div></div>
      <div class="stat-box"><div class="k">WebGPU / Vulkan</div><div class="v" id="ms-gpu">-</div></div>
      <div class="stat-box"><div class="k">System Disk (/data)</div><div class="v" id="ms-disk">-</div></div>
      <div class="stat-box"><div class="k">Personal Drive (/home/user)</div><div class="v" id="ms-personal-disk">-</div></div>
      <div class="stat-box"><div class="k">EROFS Streamed Read</div><div class="v" id="ms-read">-</div></div>
    </div>

    <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:8px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div>
          <div class="label">Personal Drive & System Cache</div>
          <div class="desc" id="ms-drive-desc">${configuredDriveGiB} GiB local OPFS drive at /home/user (also linked at /workspace/my-files). Clearing caches never touches your personal drive.</div>
        </div>
        <div class="seg-group" style="flex-wrap:wrap;">
          <button class="btn sm" id="ms-btn-open-files">Open Files</button>
          <button class="btn sm" id="ms-btn-export-drive">Export .tar.gz</button>
          <button class="btn sm" id="ms-btn-import-drive">Import .tar.gz</button>
          <button class="btn sm" id="ms-btn-clear-cache">Clear Cache</button>
          <button class="btn sm" id="ms-btn-wipe-drive" style="color:var(--red);">Wipe Drive</button>
        </div>
      </div>
      <input id="ms-imp-drive-file" type="file" accept=".gz,.tgz" style="display:none;" />
      <div id="ms-wipe-confirm" style="display:none;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid rgba(220,38,38,0.35);background:rgba(220,38,38,0.08);font-size:12px;">
        <span>Erase all files in /home/user OPFS drive and reboot cleanly? Export a backup first if needed.</span>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button class="btn sm" id="ms-btn-wipe-cancel">Cancel</button>
          <button class="btn sm" id="ms-btn-wipe-yes" style="background:var(--red);border-color:var(--red);color:#fff;font-weight:600;">Confirm Wipe</button>
        </div>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Personal Drive Size (OPFS)</div>
        <div class="desc" id="ms-drive-size-desc">Sparse local ext4 capacity (uses only bytes written). Growing applies on reboot.</div>
      </div>
      <div class="seg-group" id="seg-drive-gib">
        <button class="btn sm" data-gib="8">8 GiB</button>
        <button class="btn sm" data-gib="16">16 GiB</button>
        <button class="btn sm" data-gib="32">32 GiB</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Virtual CPUs (SMP)</div>
        <div class="desc" id="ms-cpu-desc">Default 8 vCPUs. Applied when you reboot the VM.</div>
      </div>
      <div class="seg-group" id="seg-cpus">
        <button class="btn sm" data-cpus="1">1</button>
        <button class="btn sm" data-cpus="2">2</button>
        <button class="btn sm" data-cpus="4">4</button>
        <button class="btn sm" data-cpus="8">8</button>
        <button class="btn sm" data-cpus="16">16</button>
      </div>
    </div>

    <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:6px;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div class="label">Wisp Network Gateway (Cloudflare / LAN)</div>
        <span style="font-size:11px;font-family:var(--font-mono);color:var(--muted);" id="ms-net-status">-</span>
      </div>
      <div style="display:flex;gap:6px;">
        <input id="ms-wisp-url" type="text" value="${escapeHtml(configuredWispUrl)}" placeholder="wss://wisp.evision.app/"
          style="flex:1;padding:5px 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface-subtle);color:var(--text);font-family:var(--font-mono);font-size:11.8px;" />
        <button class="btn sm" id="ms-wisp-save">Apply & Reboot</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Network MAC Address</div>
        <div class="desc" id="ms-mac-desc">Persisted for VM snapshot resume. Randomizing takes effect on next reboot.</div>
      </div>
      <div class="seg-group" style="align-items:center;gap:8px;">
        <span id="ms-mac-val" style="font-family:var(--font-mono);font-size:11.8px;color:var(--text-soft);">${escapeHtml(configuredMac)}</span>
        <button class="btn sm" id="ms-mac-rand">Randomize</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">System Version</div>
        <div class="desc" id="ms-ver-desc">Running v${escapeHtml(activeManifest?.version || runningAppVersion)}, /workspace files persist across updates.</div>
      </div>
      <div class="seg-group">
        <button class="btn sm" id="ms-btn-check-upd">Check Updates</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Desktop Theme</div>
        <div class="desc">Frosted glass appearance for windows, code blocks, and terminal.</div>
      </div>
      <div class="seg-group" id="seg-theme">
        <button class="btn sm" data-theme="light">Light</button>
        <button class="btn sm" data-theme="dark">Dark</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Wallpaper</div>
        <div class="desc">Procedural high-DPI canvas backdrop.</div>
      </div>
      <div class="seg-group" id="seg-wp">
        <button class="btn sm" data-wp="star-trails">Star Trails</button>
        <button class="btn sm" data-wp="aurora">Aurora</button>
        <button class="btn sm" data-wp="glacier">Glacier</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <div class="label">Session & VM Control</div>
        <div class="desc">Save live VM snapshot locally, reset Elixir bindings, or reboot Linux.</div>
      </div>
      <div class="seg-group">
        <button class="btn sm" id="ms-btn-tile">Tile</button>
        <button class="btn sm" id="ms-btn-suspend">Suspend</button>
        <button class="btn sm" id="ms-btn-reset">↺ Reset BEAM</button>
        <button class="btn sm" id="ms-btn-reboot">⟳ Reboot VM</button>
      </div>
    </div>
  `;

  machineStatEls = {
    cpus: body.querySelector("#ms-cpus"),
    rt: body.querySelector("#ms-rt"),
    gpu: body.querySelector("#ms-gpu"),
    disk: body.querySelector("#ms-disk"),
    personalDisk: body.querySelector("#ms-personal-disk"),
    read: body.querySelector("#ms-read"),
    netStatus: body.querySelector("#ms-net-status"),
    segTheme: body.querySelector("#seg-theme"),
    segWp: body.querySelector("#seg-wp"),
    segCpus: body.querySelector("#seg-cpus"),
    segDriveGib: body.querySelector("#seg-drive-gib"),
    cpuDesc: body.querySelector("#ms-cpu-desc"),
    driveSizeDesc: body.querySelector("#ms-drive-size-desc"),
  };

  body.querySelector("#ms-btn-open-files").addEventListener("click", () => openFilesWindow(PERSONAL_DRIVE_ROOT));
  body.querySelector("#ms-btn-export-drive").addEventListener("click", () => exportPersonalDriveTar());
  const msImpFile = body.querySelector("#ms-imp-drive-file");
  body.querySelector("#ms-btn-import-drive").addEventListener("click", () => msImpFile.click());
  msImpFile.addEventListener("change", () => {
    const f = msImpFile.files?.[0];
    if (f) {
      importPersonalDriveTar(f);
      msImpFile.value = "";
    }
  });
  body.querySelector("#ms-btn-clear-cache").addEventListener("click", () => clearSystemCaches());
  const wipeConfirm = body.querySelector("#ms-wipe-confirm");
  body.querySelector("#ms-btn-wipe-drive").addEventListener("click", () => {
    wipeConfirm.style.display = "flex";
  });
  body.querySelector("#ms-btn-wipe-cancel").addEventListener("click", () => {
    wipeConfirm.style.display = "none";
  });
  body.querySelector("#ms-btn-wipe-yes").addEventListener("click", () => {
    wipeConfirm.style.display = "none";
    wipePersonalDrive();
  });

  machineStatEls.segDriveGib.querySelectorAll("[data-gib]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextGiB = Number(btn.dataset.gib);
      if (nextGiB !== 8 && nextGiB !== 16 && nextGiB !== 32) return;
      configuredDriveGiB = nextGiB;
      localStorage.setItem("evision_drive_gib", String(configuredDriveGiB));
      syncMachineSettingsUI();
      if (machineStatEls.driveSizeDesc) {
        machineStatEls.driveSizeDesc.textContent = `Configured ${configuredDriveGiB} GiB, click Reboot VM to apply online growfs.`;
      }
    });
  });

  machineStatEls.segCpus.querySelectorAll("[data-cpus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      configuredCpus = Number(btn.dataset.cpus);
      localStorage.setItem("evision_cpus", String(configuredCpus));
      syncMachineSettingsUI();
      if (machineStatEls.cpuDesc) {
        machineStatEls.cpuDesc.textContent = `Configured ${configuredCpus} vCPUs, click Reboot VM to apply.`;
      }
    });
  });

  body.querySelector("#ms-wisp-save").addEventListener("click", () => {
    configuredWispUrl = body.querySelector("#ms-wisp-url").value.trim();
    localStorage.setItem("evision_wisp_url", configuredWispUrl);
    rebootVM();
  });

  body.querySelector("#ms-mac-rand").addEventListener("click", async () => {
    configuredMac = randomizeNetMac();
    await clearVmSession();
    const valEl = body.querySelector("#ms-mac-val");
    const descEl = body.querySelector("#ms-mac-desc");
    if (valEl) valEl.textContent = configuredMac;
    if (descEl) descEl.textContent = "MAC randomized, click Reboot VM to apply.";
  });

  body.querySelector("#ms-btn-check-upd").addEventListener("click", () => {
    checkForUpdatesNow(true);
  });

  body.querySelector("#ms-btn-suspend").addEventListener("click", () => suspendVM());

  machineStatEls.segTheme.querySelectorAll("[data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.dataset.theme));
  });
  machineStatEls.segWp.querySelectorAll("[data-wp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      wallpaper.setPreset(btn.dataset.wp);
      syncMachineSettingsUI();
    });
  });

  body.querySelector("#ms-btn-tile").addEventListener("click", () => {
    openTutorialWindow();
    wm.tileDefaults("tutorial", "terminal-main");
  });
  body.querySelector("#ms-btn-reset").addEventListener("click", () => resetBeamBindings());
  body.querySelector("#ms-btn-reboot").addEventListener("click", () => rebootVM());

  wm.createWindow({
    id: "machine",
    title: "Machine",
    shortTitle: "Machine",
    icon: ICONS.settings,
    closable: true,
    w: 580,
    h: 610,
    minW: 380,
    minH: 360,
    contentEl: body,
    onClose: () => {
      machineStatEls = {};
      if (machineUpdateTimer) {
        clearInterval(machineUpdateTimer);
        machineUpdateTimer = null;
      }
    },
  });

  syncMachineSettingsUI();
  updateMachineStats();
  if (!machineUpdateTimer) {
    machineUpdateTimer = setInterval(updateMachineStats, 1500);
  }
}

function syncMachineSettingsUI() {
  if (!machineStatEls.segTheme) return;
  machineStatEls.segTheme.querySelectorAll("[data-theme]").forEach((b) => {
    b.classList.toggle("active", b.dataset.theme === currentTheme);
  });
  machineStatEls.segWp.querySelectorAll("[data-wp]").forEach((b) => {
    b.classList.toggle("active", b.dataset.wp === wallpaper.preset);
  });
  machineStatEls.segCpus?.querySelectorAll("[data-cpus]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.cpus) === configuredCpus);
  });
  machineStatEls.segDriveGib?.querySelectorAll("[data-gib]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.gib) === configuredDriveGiB);
  });
}

function updateMachineStats() {
  if (!machineStatEls.cpus) return;
  const cpuText =
    metrics.cpuLimit && metrics.cpus < configuredCpus
      ? `${metrics.cpus} / ${configuredCpus} vCPUs (${metrics.cpuLimit.reason})`
      : `${metrics.cpus} vCPU${metrics.cpus > 1 ? "s" : ""}`;
  machineStatEls.cpus.textContent = cpuText;
  machineStatEls.rt.textContent = `OTP ${metrics.otp}, Elixir ${metrics.elixir}`;
  machineStatEls.gpu.textContent = metrics.gpuAdapter;
  machineStatEls.disk.textContent = metrics.storageState;
  if (machineStatEls.personalDisk) {
    machineStatEls.personalDisk.textContent = metrics.personalStorageState;
  }
  machineStatEls.netStatus.textContent = metrics.netState;

  if (vm) {
    try {
      const s = vm.stats();
      if (s?.block) {
        machineStatEls.read.textContent = `${formatMB(s.block.bytesRead)} (${s.block.reads} ops)`;
      }
      if (s?.net) {
        const tx = ((s.net.txBytes || 0) / 1024).toFixed(0);
        const rx = ((s.net.rxBytes || 0) / 1024).toFixed(0);
        machineStatEls.netStatus.textContent = `Wisp ↑${tx} KB ↓${rx} KB`;
      }
    } catch {}
  }
}

// ==========================================================================
// 6. Persistent BEAM Daemon, VM Snapshot Suspend/Resume & Lifecycle
// ==========================================================================
async function acquireEvisionOpfsLock() {
  if (opfsLockAcquired) return hasOpfsLock;
  if (!navigator.locks || typeof navigator.locks.request !== "function") {
    hasOpfsLock = true;
    opfsLockAcquired = true;
    return true;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const acquired = await new Promise((resolve) => {
      navigator.locks
        .request("evision_vm_host_v1", { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          resolve(true);
          return new Promise((release) => {
            releaseOpfsLock = release;
          });
        })
        .catch(() => resolve(true));
    });
    if (acquired) {
      hasOpfsLock = true;
      opfsLockAcquired = true;
      window.addEventListener(
        "pagehide",
        () => {
          if (releaseOpfsLock) {
            try { releaseOpfsLock(); } catch {}
            releaseOpfsLock = null;
          }
        },
        { once: true }
      );
      return true;
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  hasOpfsLock = false;
  return false;
}

function buildKernelOptions({ manifest, cpus, hasWebGPU, restoreSnap = null }) {
  const netSpec = configuredWispUrl
    ? {
        kind: "net",
        mac: configuredMac,
        backend: {
          kind: "wisp",
          servers: [configuredWispUrl],
          ...(RUNTIME_CONFIG.fetchRoutes ? { routes: RUNTIME_CONFIG.fetchRoutes } : {}),
        },
      }
    : undefined;

  const deb = manifest.images.debian;
  const ev = manifest.images.evision;
  const lb = manifest.images.livebook;

  const distroSpec = deb.sha256 ? { kind: "http", url: deb.url, readOnly: true, sha256: deb.sha256 } : deb.url;
  const disks = [
    {
      kind: "http",
      url: ev.url,
      readOnly: true,
      ...(ev.sha256 ? { sha256: ev.sha256 } : {}),
    },
    {
      kind: "http",
      url: lb.url,
      readOnly: true,
      ...(lb.sha256 ? { sha256: lb.sha256 } : {}),
    },
  ];
  if (hasOpfsLock) {
    disks.push(
      {
        kind: "data",
        template: "bundled",
        backend: "opfs",
        name: "evision_workspace",
        size: 4 * 1024 * 1024 * 1024, // 4 GiB sparse persistent OPFS system/cache disk (/data)
        optional: true,
      },
      {
        kind: "data",
        template: "bundled",
        backend: "opfs",
        name: "evision_personal_drive",
        size: configuredDriveGiB * 1024 * 1024 * 1024, // Growable 8/16/32 GiB sparse OPFS personal drive (/home/user)
        optional: true,
      }
    );
  }

  return {
    distro: distroSpec,
    disks,
    memoryMiB: 2048,
    memoryFallbackMiB: [1024, 512],
    worker: restoreSnap ? { transferRestore: true } : true,
    cpus,
    shm: true,
    camera: cameraHub.asCameraSource(),
    vk: hasWebGPU ? { powerPreference: "high-performance" } : false,
    gl: true,
    va: true,
    net: netSpec,
    ...(restoreSnap ? { restore: restoreSnap } : {}),
    commands: {
      "kw-imshow": (ctx) => handleImshowCommand(ctx),
    },
    onProgress: (p) => {
      if (p?.stage) setStatus("busy", restoreSnap ? `Resuming session (${p.stage})...` : `Booting Linux (${p.stage})...`);
    },
  };
}

async function reconnectResumedLivebook(savedMeta) {
  if (!savedMeta?.livebookRunning || !vm) return;
  try {
    const res = await vm.fetch("http://127.0.0.1:8080/public/health");
    if (res.status !== 200) return;

    livebookMounted = true;
    livebookNotebooksSynced = true;
    if (!livebookBridge) {
      livebookBridge = createLivebookBridge({
        vm,
        port: 8080,
        iframePort: 8081,
        basePath: "/livebook",
        transport: livebookTransport,
        swUrl: "/sw.js",
        shimSourceUrl: "/bridge/ws_shim.js",
        onServerDown: () => ensureLivebookHealthy(),
      });
      await livebookBridge.registerServiceWorker();
    }
    livebookState = "ready";
    livebookBootSec = "resumed";
    await vm.exec("sh", ["-c", PROTECT_BEAM_OOM_CMD], { user: "root" }).catch(() => {});

    if (savedMeta.ui?.livebookOpen) {
      openLivebookWindow(savedMeta.ui.livebookRoute || "/");
    }
  } catch (err) {
    console.warn("[livebook resume]", err);
  }
}

async function bootVM({ fresh = false } = {}) {
  clearSuspendedToast();
  vmSuspended = false;
  const mainTerm = terminalWindows.get("terminal-main");

  setStatus("busy", "Checking WebAssembly JSPI and WebGPU...");
  const tCheck = performance.now();
  const [support, hasWebGPU, appVer] = await Promise.all([
    checkSupport(),
    probeWebGPU(),
    fetchAppVersion(),
    acquireEvisionOpfsLock(),
  ]);
  const checkMs = Math.round(performance.now() - tCheck);
  activeHasWebGPU = hasWebGPU;
  if (appVer?.appVersion) {
    runningAppVersion = appVer.appVersion;
    appVersionLoaded = true;
  }

  if (!support.ok) {
    setStatus("error", "Browser unsupported (needs JSPI)");
    mainTerm?.writeBootLine("ERR", `Browser unsupported: ${support.problems.join("; ")}`, checkMs);
    return;
  }

  const freshRequested = fresh || consumeFreshBootOnce();
  metrics.netState = configuredWispUrl ? `Wisp (${configuredWispUrl})` : "Offline";

  // 1. Attempt automatic restore if a single saved VM snapshot exists locally
  if (!freshRequested && hasOpfsLock) {
    const saved = await loadVmSession();
    const canResume =
      saved?.meta?.version === 2 &&
      saved?.meta?.manifest?.images?.debian?.url &&
      saved?.bytes?.byteLength > 0 &&
      saved.meta.netEnabled === Boolean(configuredWispUrl) &&
      saved.meta.mac === configuredMac &&
      saved.meta.gpu === Boolean(hasWebGPU);

    if (canResume) {
      activeManifest = saved.meta.manifest;
      setStatus("busy", "Resuming saved Linux session...");
      const tResume = performance.now();
      let decoded = null;
      try {
        decoded = decodeSnapshot(saved.bytes);
        const opts = buildKernelOptions({
          manifest: activeManifest,
          cpus: saved.meta.cpus || configuredCpus,
          hasWebGPU,
          restoreSnap: decoded,
        });
        vm = await createKernel(opts);
        decoded = null;

        // Consume snapshot now that the guest will write /data again
        await clearVmSession();
        await vm.exec("sh", ["-c", ENABLE_ZRAM_SWAP_CMD], { user: "root" }).catch(() => {});

        metrics.bootMs = Math.round(performance.now() - tResume);
        const stats = vm.stats();
        metrics.cpus = stats?.cpus || saved.meta.cpus || configuredCpus;
        metrics.cpuLimit = stats?.cpuLimit || null;
        metrics.storageState = "OPFS (resumed)";
        livebookMounted = Boolean(saved.meta.livebookMounted);
        livebookNotebooksSynced = Boolean(saved.meta.livebookNotebooksSynced);

        mainTerm?.writeBootLine(
          "OK",
          `Resumed suspended session (${metrics.cpus} vCPU${metrics.cpus > 1 ? "s" : ""}, v${activeManifest.version})`,
          metrics.bootMs
        );

        await startPlaygroundDaemon(mainTerm, { resumed: true, savedTtys: saved.meta.ttys || [] });
        await refreshPersonalDriveStats();
        if (filesRefs) await refreshFilesWindow();

        if (saved.meta.ui?.playgroundOpen) {
          openPlaygroundWindow(saved.meta.ui.playgroundCode || null, saved.meta.ui.playgroundTitle || "Preview");
        }
        if (saved.meta.ui?.filesOpen) {
          openFilesWindow(saved.meta.ui.filesDir || PERSONAL_DRIVE_ROOT);
        }
        await reconnectResumedLivebook(saved.meta);

        showNoticeToast(
          "Session resumed",
          `Restored VM suspended ${formatRelativeAge(saved.meta.savedAt)}.`
        );
        startBackgroundMaintenance();
        setTimeout(() => checkForUpdatesNow(false), 3000);
        return;
      } catch (err) {
        decoded = null;
        console.warn("[resume failed, falling back to fresh boot]", err);
        await clearVmSession();
        mainTerm?.writeBootLine("INFO", `Saved snapshot could not resume (${err.message}), booting fresh`);
      }
    } else if (saved?.meta) {
      await clearVmSession();
    }
  }

  // 2. Normal fresh boot using latest R2 SemVer manifest (or fallback v1 URLs)
  if (mainTerm) {
    mainTerm.tabs[0].term.writeln("\x1b[1mevision.app\x1b[0m, Elixir and OpenCV 5.1.0 on WebAssembly Linux");
    mainTerm.tabs[0].term.writeln("");
  }
  mainTerm?.writeBootLine(
    "OK",
    `Browser capabilities ready (JSPI + ${hasWebGPU ? `WebGPU: ${metrics.gpuAdapter}` : "WebGL2"})`,
    checkMs
  );

  const fetchedManifest = await fetchImageManifest(RUNTIME_CONFIG.manifestUrl);
  const pinned = getPinnedManifest();
  activeManifest = fetchedManifest || pinned || buildFallbackManifest(RUNTIME_CONFIG);
  setPinnedManifest(activeManifest);

  const requestedCpus = configuredCpus;
  setStatus("busy", "Booting aarch64 Linux kernel...");
  const tBoot = performance.now();

  try {
    vm = await createKernel(
      buildKernelOptions({
        manifest: activeManifest,
        cpus: requestedCpus,
        hasWebGPU,
        restoreSnap: null,
      })
    );
  } catch (err) {
    setStatus("error", "Kernel boot failed");
    mainTerm?.writeBootLine("ERR", `Kernel boot failed: ${err.message}`);
    return;
  }

  metrics.bootMs = Math.round(performance.now() - tBoot);
  const stats = vm.stats();
  metrics.cpus = stats?.cpus || requestedCpus;
  metrics.cpuLimit = stats?.cpuLimit || null;
  mainTerm?.writeBootLine(
    "OK",
    `Booted aarch64 Linux (${metrics.cpus} vCPU${metrics.cpus > 1 ? "s" : ""}, V4L2 /dev/video0, WebGPU Vulkan, Wisp net)`,
    metrics.bootMs
  );

  // Mount /opt/evision (EROFS /dev/wdb), 4 GiB OPFS system disk (/dev/wdd -> /data),
  // and 8 GiB OPFS personal drive (/dev/wde -> /home/user, linked at /workspace/my-files).
  // /dev/wdc (livebook-opt.erofs) is left unmounted until Livebook is opened, so 0 bytes are read at boot.
  setStatus("busy", "Mounting /opt/evision and OPFS drives...");
  const tMount = performance.now();
  const mnt = await vm.exec(
    "sh",
    [
      "-c",
      'set -e\n' +
        'mkdir -p /opt/evision /opt/livebook /data /home/user\n' +
        'mountpoint -q /opt/evision || mount -t erofs -o ro /dev/wdb /opt/evision\n' +
        'if [ -b /dev/wdd ]; then\n' +
        '  if ! mountpoint -q /data; then\n' +
        '    o=noatime,commit=1\n' +
        '    [ "$(cat /sys/class/block/wdd/queue/discard_max_bytes 2>/dev/null)" -gt 0 ] 2>/dev/null && o=$o,discard\n' +
        '    mount -t ext4 -o "$o" /dev/wdd /data 2>/dev/null || mount /dev/wdd /data 2>/dev/null || true\n' +
        '  fi\n' +
        '  if mountpoint -q /data; then\n' +
        '    [ -x /usr/bin/kwbox ] && /usr/bin/kwbox growfs /dev/wdd /data >/dev/null 2>&1 || true\n' +
        '    mkdir -p /data/workspace /data/mix /data/hex /data/cache/pythonx\n' +
        '    rm -rf /workspace && ln -sfn /data/workspace /workspace\n' +
        '    echo "OPFS_OK $(df -h /data | awk \'NR==2{print $2}\')"\n' +
        '  else\n' +
        '    mkdir -p /workspace /data/mix /data/hex /data/cache/pythonx\n' +
        '    echo "TMPFS"\n' +
        '  fi\n' +
        'else\n' +
        '  mkdir -p /workspace /data/mix /data/hex /data/cache/pythonx\n' +
        '  echo "TMPFS"\n' +
        'fi\n' +
        'if [ -b /dev/wde ]; then\n' +
        '  if ! mountpoint -q /home/user; then\n' +
        '    o=noatime,commit=1\n' +
        '    [ "$(cat /sys/class/block/wde/queue/discard_max_bytes 2>/dev/null)" -gt 0 ] 2>/dev/null && o=$o,discard\n' +
        '    mount -t ext4 -o "$o" /dev/wde /home/user 2>/dev/null || mount /dev/wde /home/user 2>/dev/null || true\n' +
        '  fi\n' +
        '  if mountpoint -q /home/user; then\n' +
        '    [ -x /usr/bin/kwbox ] && /usr/bin/kwbox growfs /dev/wde /home/user >/dev/null 2>&1 || true\n' +
        '    echo "PERSONAL_OK $(df -B1 /home/user | awk \'NR==2{print $2,$3,$4,$5}\')"\n' +
        '  else\n' +
        '    echo "PERSONAL_TMPFS"\n' +
        '  fi\n' +
        'else\n' +
        '  echo "PERSONAL_TMPFS"\n' +
        'fi\n' +
        'if [ -L /workspace/my-files ] || [ ! -e /workspace/my-files ]; then\n' +
        '  ln -sfn /home/user /workspace/my-files\n' +
        'fi\n' +
        'ln -sfn /home/user /my-files\n' +
        'cat > /etc/profile.d/evision.sh <<\'EOF\'\n' +
        'export PATH="/opt/evision/bin:/opt/evision/elixir/bin:/opt/evision/erlang/bin:/run/kw/bin:$PATH"\n' +
        'export ELIXIR_ERL_OPTIONS="+fnu"\n' +
        'export ERL_LIBS="/opt/evision/apps"\n' +
        'export MIX_HOME="/data/mix"\n' +
        'export HEX_HOME="/data/hex"\n' +
        'export XDG_CACHE_HOME="/data/cache"\n' +
        'export PYTHONX_CACHE_DIR="/data/cache/pythonx"\n' +
        'export EVISION_DRIVE="/home/user"\n' +
        'EOF\n' +
        ENABLE_ZRAM_SWAP_CMD,
    ],
    { user: "root" }
  );
  metrics.mountMs = Math.round(performance.now() - tMount);
  if ((mnt.exitCode ?? mnt.code) !== 0) {
    setStatus("error", "Mount failed");
    mainTerm?.writeBootLine("ERR", `Mount failed: ${mnt.stderr || mnt.stdout}`, metrics.mountMs);
    return;
  }

  const mntOut = (mnt.stdout || "").trim();
  const opfsMatch = mntOut.match(/OPFS_OK\s+(\S+)/);
  const personalOk = parsePersonalDfLine(mntOut);
  if (!personalOk) {
    metrics.personalPersistent = false;
    metrics.personalTotalBytes = 0;
    metrics.personalUsedBytes = 0;
    metrics.personalAvailBytes = 0;
    metrics.personalPct = 0;
    metrics.personalStorageState = "Memory (/home/user)";
  }
  syncDesktopDriveIcon();
  syncFilesMeterUI();

  if (opfsMatch && personalOk) {
    metrics.storageState = `OPFS (${opfsMatch[1]})`;
    mainTerm?.writeBootLine(
      "OK",
      `Mounted /opt/evision (EROFS), /data (${opfsMatch[1]} OPFS), and /home/user (${formatBytes(metrics.personalTotalBytes)} personal drive)`,
      metrics.mountMs
    );
  } else if (opfsMatch) {
    metrics.storageState = `OPFS (${opfsMatch[1]})`;
    mainTerm?.writeBootLine("OK", `Mounted /opt/evision (EROFS) + /data (${opfsMatch[1]} persistent OPFS)`, metrics.mountMs);
  } else {
    metrics.storageState = hasOpfsLock ? "Memory (/workspace)" : "Memory (OPFS locked by another tab)";
    mainTerm?.writeBootLine(
      "OK",
      hasOpfsLock
        ? "Mounted /opt/evision (EROFS, lazy HTTP Range)"
        : "Mounted /opt/evision (EROFS); another evision.app tab holds local OPFS storage, using memory storage here",
      metrics.mountMs
    );
    if (!hasOpfsLock) {
      metrics.personalStorageState = "Memory (locked by another tab)";
      showNoticeToast(
        "Another evision.app tab is open",
        "Local OPFS storage (/data and /home/user) is already locked by another tab. This tab is running in temporary memory mode; close the other tab and reload for persistent storage.",
        8500
      );
    }
  }

  setStatus("busy", "Warming BEAM + OpenCV 5.1.0...");
  await startPlaygroundDaemon(mainTerm, { resumed: false });
  if (filesRefs) await refreshFilesWindow();
  startBackgroundMaintenance();
  setTimeout(() => checkForUpdatesNow(false), 3000);
}

async function startPlaygroundDaemon(mainTerm, { resumed = false, savedTtys = [] } = {}) {
  const t0 = performance.now();
  daemon = await vm.spawn(
    "/opt/evision/bin/evision-elixir",
    ["/opt/evision/bin/playground_daemon.exs"],
    { pty: false, user: "root", cwd: "/workspace" }
  );
  daemonWriter = daemon.stdin.getWriter();

  (async () => {
    const dec = new TextDecoder();
    const reader = daemon.stderr.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const s = dec.decode(value, { stream: true });
      if (s.trim()) console.warn("[beam stderr]", s);
    }
  })().catch(() => {});

  const readyPromise = new Promise((resolve, reject) => {
    let buf = "";
    const dec = new TextDecoder();
    const reader = daemon.stdout.getReader();
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith("__EVISION_JSON__")) continue;
            const msg = JSON.parse(line.slice("__EVISION_JSON__".length));
            if (msg.type === "ready") {
              resolve(msg);
            } else if (msg.type === "result" && pendingEvals.has(msg.id)) {
              const fn = pendingEvals.get(msg.id);
              pendingEvals.delete(msg.id);
              fn(msg);
            } else if (msg.type === "reset") {
              logPlayground("Elixir variable bindings reset to clean state.");
              if (tutorialTimingEl) tutorialTimingEl.textContent = "BEAM state reset ✓";
            }
          }
        }
      } catch (e) {
        reject(e);
      }
    })();
  });

  const ready = await readyPromise;
  await vm.exec("sh", ["-c", PROTECT_BEAM_OOM_CMD], { user: "root" }).catch(() => {});
  metrics.warmupMs = Math.round(performance.now() - t0);
  metrics.daemonWarmupMs = ready.warmup_ms;
  metrics.otp = ready.otp;
  metrics.elixir = ready.elixir;
  vmReady = true;

  if (!resumed) {
    mainTerm?.writeBootLine(
      "OK",
      `Warmed BEAM OTP ${ready.otp} + Elixir ${ready.elixir} + OpenCV 5.1.0 NIF`,
      metrics.warmupMs
    );
    mainTerm?.writeBootBanner();
  }

  // On resume, reattach saved detachable bash PTYs first before spawning new tabs
  let ttyIdx = 0;
  for (const tw of terminalWindows.values()) {
    for (const tab of tw.tabs) {
      if (tab.connected) continue;
      let attached = false;
      if (resumed && ttyIdx < savedTtys.length) {
        attached = await tw.attachShell(tab, savedTtys[ttyIdx++]);
      }
      if (!attached) {
        await tw.connectShell(tab);
      }
    }
  }

  if (pgRunBtn) pgRunBtn.disabled = false;
  logPlayground("Ready.");
  setStatus("ready", "Ready");
  updateMachineStats();
}

async function suspendVM() {
  if (!vm || !vmReady || suspendInProgress) return;
  suspendInProgress = true;
  setStatus("busy", "Saving VM snapshot locally...");
  if (pgRunBtn) pgRunBtn.disabled = true;

  const ui = persistDesktopState();
  let savedMeta = null;

  try {
    await vm.exec("sync", [], { user: "root" }).catch(() => {});
    await vm.snapshot({
      commit: async (snap, signal) => {
        const encoded = encodeSnapshot(snap);
        const meta = {
          version: 2,
          cpus: metrics.cpus,
          mac: configuredMac,
          netEnabled: Boolean(configuredWispUrl),
          gpu: Boolean(activeHasWebGPU),
          manifest: activeManifest,
          appVersion: runningAppVersion,
          ttys: snap.ttys || [],
          ui,
          livebookRunning: livebookState === "ready",
          livebookMounted,
          livebookNotebooksSynced,
        };
        savedMeta = await saveVmSession(meta, encoded, signal);
      },
    });

    // VM stopped cleanly at the committed snapshot point
    try { livebookBridge?.destroy?.(); } catch {}
    livebookProc = null;
    livebookBridge = null;
    livebookState = "idle";
    livebookStartPromise = null;
    if (wm.windows.has("livebook")) {
      wm.close("livebook");
    }

    vm = null;
    vmReady = false;
    vmSuspended = true;
    daemon = null;
    daemonWriter = null;
    pendingEvals.clear();
    evalBusy = false;

    for (const tw of terminalWindows.values()) {
      for (const tab of tw.tabs) {
        tab.shell = null;
        tab.connected = false;
        tab.term.writeln("\r\n\x1b[36m[Session suspended locally. Click Resume or reopen this tab to continue.]\x1b[0m");
      }
    }

    setStatus("ready", "Session suspended");
    showSuspendedToast(savedMeta);
  } catch (err) {
    console.error("[suspendVM]", err);
    if (pgRunBtn) pgRunBtn.disabled = false;
    setStatus("ready", "Ready");
    showNoticeToast("Could not suspend session", err?.message || String(err), 6000);
  } finally {
    suspendInProgress = false;
  }
}

// Serialized evaluation queue so "Run 1..N" resolves each cell cleanly in order!
let evalChain = Promise.resolve();

function evalInBeam(code, defaultTitle = "Preview") {
  if (!daemonWriter) {
    setStatus("busy", "Still booting Linux VM, please wait a second.");
    return Promise.resolve(null);
  }
  const job = evalChain.then(async () => {
    evalBusy = true;
    setStatus("busy", "Running OpenCV 5.1.0…");
    if (pgRunBtn) pgRunBtn.disabled = true;

    const id = String(++reqCounter);
    const resPromise = new Promise((resolve) => pendingEvals.set(id, resolve));
    const payload = `${id}:${toBase64Utf8(defaultTitle)}:${toBase64Utf8(code)}\n`;
    await daemonWriter.write(new TextEncoder().encode(payload));

    const res = await resPromise;
    metrics.lastEvalMs = res.elapsed_ms;
    if (pgTimingEl) pgTimingEl.textContent = `${res.elapsed_ms} ms`;
    if (tutorialTimingEl) tutorialTimingEl.textContent = `${res.elapsed_ms} ms`;

    if (res.ok) {
      const lines = [];
      if (res.stdout) lines.push(res.stdout.trimEnd());
      lines.push("=> " + res.value);
      logPlayground(lines.join("\n"), false);
    } else {
      logPlayground((res.stdout ? res.stdout + "\n" : "") + res.error, true);
    }

    setStatus("ready", `Ready, last eval ${res.elapsed_ms} ms`);
    if (pgRunBtn) pgRunBtn.disabled = false;
    evalBusy = false;
    updateMachineStats();
    return res;
  });

  evalChain = job.catch(() => {});
  return job;
}

async function stopLiveCamera() {
  liveCameraStopping = true;
  if (daemonWriter) {
    await daemonWriter.write(new TextEncoder().encode("STOP_CAMERA\n"));
  }
}

async function resetBeamBindings() {
  liveCameraStopping = true;
  if (!daemonWriter) return;
  await daemonWriter.write(new TextEncoder().encode("RESET\n"));
}

async function rebootVM() {
  if (!vm && !vmSuspended) return;
  clearSuspendedToast();
  setStatus("busy", "Rebooting Linux VM...");
  vmReady = false;
  vmSuspended = false;
  if (pgRunBtn) pgRunBtn.disabled = true;

  await clearVmSession();

  // Cleanly tear down Livebook bridge & process before stopping VM
  try { livebookProc?.kill?.(); } catch {}
  try { livebookBridge?.destroy?.(); } catch {}
  livebookProc = null;
  livebookBridge = null;
  livebookState = "idle";
  livebookStartPromise = null;
  livebookMounted = false;
  livebookNotebooksSynced = false;
  livebookBootSec = null;
  if (wm.windows.has("livebook")) {
    wm.close("livebook");
  }

  try { vm?.stop?.(); } catch {}
  vm = null;
  daemon = null;
  daemonWriter = null;
  pendingEvals.clear();
  evalBusy = false;

  for (const tw of terminalWindows.values()) {
    for (const tab of tw.tabs) {
      tab.shell = null;
      tab.connected = false;
      tab.term.clear();
    }
  }
  await bootVM({ fresh: true });
}

// ==========================================================================
// Bootstrap Desktop
// ==========================================================================
initDesktopIcons();
initTaskbar();
applyTheme(currentTheme);

openTutorialWindow();
new TerminalWindowController({
  id: "terminal-main",
  title: "Terminal",
  shortTitle: "Terminal",
  closable: false,
});
wm.tileDefaults("tutorial", "terminal-main");
if (wm.isMobile()) wm.focus("tutorial");

bootVM();
