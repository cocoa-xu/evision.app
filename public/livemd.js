// ==========================================================================
// evision.app, Native Livebook (.livemd) Step-by-Step Parser & Catalog
// ==========================================================================

export const NOTEBOOKS = [
  {
    id: "pixels_and_color",
    section: "Foundations",
    num: "01",
    shortTitle: "Color Spaces & HSV",
    file: "/notebooks/pixels_and_color.livemd",
    hero: true,
    lead: "Step through BGR to HSV conversion, dual-band red hue thresholding, and mask extraction.",
  },
  {
    id: "nx_gamma_lut",
    section: "Foundations",
    num: "02",
    shortTitle: "Nx Interop & LUT",
    file: "/notebooks/nx_gamma_lut.livemd",
    lead: "Inspect image tensors in Nx and accelerate gamma correction with a 256-entry lookup table.",
  },
  {
    id: "filtering_and_canny",
    section: "Foundations",
    num: "03",
    shortTitle: "Filtering & Canny",
    file: "/notebooks/filtering_and_canny.livemd",
    widget: "canny-sliders",
    lead: "2D Gaussian smoothing, Sobel gradients, hysteresis thresholds, and live interactive sliders.",
  },
  {
    id: "contours",
    section: "Classical CV (.livemd)",
    num: "04",
    shortTitle: "Find & Draw Contours",
    file: "/notebooks/find_and_draw_contours.livemd",
    official: true,
    lead: "Official Evision Livebook. Grayscale, Otsu binarization, contour extraction, area filtering, and drawing.",
  },
  {
    id: "pca",
    section: "Classical CV (.livemd)",
    num: "05",
    shortTitle: "PCA Orientation",
    file: "/notebooks/pca.livemd",
    official: true,
    lead: "Official Evision Livebook. Principal Component Analysis to extract object centroids and principal axes.",
  },
  {
    id: "homography",
    section: "Geometry (.livemd)",
    num: "06",
    shortTitle: "Homography & Warp",
    file: "/notebooks/homography_and_warp.livemd",
    lead: "Solve a 3x3 planar homography from 4 corner correspondences to rectify perspective distortion.",
  },
  {
    id: "warp_polar",
    section: "Geometry (.livemd)",
    num: "07",
    shortTitle: "Polar & Log-Polar",
    file: "/notebooks/warp_polar.livemd",
    official: true,
    lead: "Official Evision Livebook. Unwrap circular geometry into linear or semilog polar space and invert back.",
  },
  {
    id: "stitching",
    section: "Geometry (.livemd)",
    num: "08",
    shortTitle: "Panorama Stitching",
    file: "/notebooks/stitching.livemd",
    official: true,
    lead: "Official Evision Livebook. Fetch 3 overlapping photos over Wisp onto OPFS and stitch a panorama.",
  },
  {
    id: "orb",
    section: "Features & Detection",
    num: "09",
    shortTitle: "ORB Keypoints",
    file: "/notebooks/orb_features.livemd",
    lead: "Rotation-invariant Oriented FAST keypoints and 256-bit binary BRIEF descriptors.",
  },
  {
    id: "qrcode",
    section: "Features & Detection",
    num: "10",
    shortTitle: "QR Encode & Decode",
    file: "/notebooks/qrcode.livemd",
    official: true,
    lead: "Official Evision Livebook. Encode a string to a QR matrix, decode it back, and slice keypoints via Nx.",
  },
  {
    id: "v4l2_video",
    section: "Live Video & DNN",
    num: "11",
    shortTitle: "V4L2 Video & Motion",
    file: "/notebooks/v4l2_live_video.livemd",
    widget: "camera-source",
    lead: "Stream live frames from Linux /dev/video0 for frame-difference motion tracking, Canny edges, and QR tracking.",
  },
  {
    id: "dnn_yunet",
    section: "Live Video & DNN",
    num: "12",
    shortTitle: "YuNet Face Detection",
    file: "/notebooks/dnn_yunet_face.livemd",
    widget: "yunet-photo",
    lead: "Download OpenCV Zoo's 228 KB YuNet ONNX network onto OPFS disk for live face and 5-landmark inference.",
  },
];

// ==========================================================================
// Parse any standard Livebook `.livemd` document into structured blocks
// ==========================================================================
export function parseLivemd(rawText, notebookMeta = {}) {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let title = notebookMeta.shortTitle || "Notebook";
  let lastHeading = notebookMeta.shortTitle || "Step";
  let mdBuf = [];
  let stepNum = 0;
  let i = 0;
  let nextFenceIsPersistedOutput = false;

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    mdBuf = [];
    if (joined) blocks.push({ kind: "md", text: joined });
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip vim modelines
    if (/^<!--\s*vim:.*?-->$/.test(trimmed)) {
      i++;
      continue;
    }

    // Handle Livebook metadata comments: <!-- livebook:{...} -->
    const lbMatch = trimmed.match(/^<!--\s*livebook:(\{.*\})\s*-->$/);
    if (lbMatch) {
      try {
        const meta = JSON.parse(lbMatch[1]);
        if (meta.output === true) {
          nextFenceIsPersistedOutput = true;
        }
      } catch {}
      i++;
      continue;
    }

    // Track main H1 title (strip first H1 so we render our crisp header cleanly)
    const h1 = trimmed.match(/^#\s+(.+)$/);
    if (h1 && blocks.length === 0 && mdBuf.length === 0) {
      title = h1[1].trim();
      lastHeading = title;
      i++;
      continue;
    }

    // Track section headings for friendly default imshow window titles
    const hx = trimmed.match(/^#{2,4}\s+(.+)$/);
    if (hx) {
      lastHeading = hx[1].replace(/[`*_]/g, "").trim();
      mdBuf.push(line);
      i++;
      continue;
    }

    // Fenced code block
    const fenceOpen = trimmed.match(/^```(\w*)\s*$/);
    if (fenceOpen) {
      const lang = fenceOpen[1] || "";
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing ```

      if (nextFenceIsPersistedOutput) {
        // Discard stale persisted Livebook outputs; we show live execution output instead!
        nextFenceIsPersistedOutput = false;
        continue;
      }

      const code = codeLines.join("\n").trim();
      if (!code) continue;

      flushMd();

      // Detect Livebook Mix.install setup cell and collapse it cleanly
      if (lang === "elixir" && /^\s*Mix\.install\s*\(/.test(code)) {
        const deps = [...code.matchAll(/\{:([a-z0-9_]+)\s*,/g)].map((m) => m[1]);
        blocks.push({
          kind: "setup",
          deps: deps.length ? deps : ["evision", "nx"],
          raw: code,
        });
        continue;
      }

      if (lang === "elixir" || lang === "bash" || lang === "sh") {
        stepNum++;
        const shortBase = (notebookMeta.shortTitle || "Result").replace(/^[^a-zA-Z0-9]+/, "");
        const stepTitle =
          lastHeading && lastHeading !== title
            ? `${shortBase}, ${lastHeading.slice(0, 28)}`
            : `${shortBase}, Step ${stepNum}`;
        blocks.push({
          kind: "cell",
          step: stepNum,
          lang,
          code,
          defaultTitle: stepTitle,
        });
      } else {
        blocks.push({ kind: "md", text: "```" + lang + "\n" + code + "\n```" });
      }
      continue;
    }

    // Non-blank non-fence line resets persisted-output flag
    if (trimmed !== "") nextFenceIsPersistedOutput = false;
    mdBuf.push(line);
    i++;
  }

  flushMd();
  return { title, blocks, totalSteps: stepNum };
}

// ==========================================================================
// Markdown + KaTeX Renderer (supports display $$...$$ and inline $...$)
// ==========================================================================
export function renderMarkdownWithMath(mdText) {
  const codePlaceholders = [];
  const mathPlaceholders = [];

  let text = mdText.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push({ type: "fence", lang: lang || "", code });
    return `\n\n@@CODE_FENCE_${idx}@@\n\n`;
  });

  text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push({ type: "inline", code });
    return `@@CODE_INLINE_${idx}@@`;
  });

  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr) => {
    const idx = mathPlaceholders.length;
    mathPlaceholders.push(renderKatex(expr.trim(), true));
    return `\n\n@@MATH_BLOCK_${idx}@@\n\n`;
  });

  text = text.replace(/\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g, (_m, expr) => {
    const idx = mathPlaceholders.length;
    const isDisplayArray = expr.includes("\\begin{array}");
    mathPlaceholders.push(renderKatex(expr.trim(), isDisplayArray));
    return `@@MATH_INLINE_${idx}@@`;
  });

  text = text.replace(/@@CODE_INLINE_(\d+)@@/g, (_m, i) => "`" + codePlaceholders[Number(i)].code + "`");
  text = text.replace(/@@CODE_FENCE_(\d+)@@/g, (_m, i) => {
    const item = codePlaceholders[Number(i)];
    return "```" + item.lang + "\n" + item.code + "```";
  });

  let html = window.marked
    ? window.marked.parse(text, { gfm: true, breaks: false })
    : `<pre>${escapeHtml(text)}</pre>`;

  html = html.replace(/<p>@@MATH_BLOCK_(\d+)@@<\/p>/g, (_m, i) => mathPlaceholders[Number(i)]);
  html = html.replace(/@@MATH_BLOCK_(\d+)@@/g, (_m, i) => mathPlaceholders[Number(i)]);
  html = html.replace(/@@MATH_INLINE_(\d+)@@/g, (_m, i) => mathPlaceholders[Number(i)]);

  return html;
}

function renderKatex(expr, displayMode) {
  try {
    return window.katex
      ? window.katex.renderToString(expr, { displayMode, throwOnError: false })
      : `<code>${escapeHtml(expr)}</code>`;
  } catch {
    return `<code>${escapeHtml(expr)}</code>`;
  }
}

export function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
