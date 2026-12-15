// ==========================================================================
// evision.app, Switchable V4L2 Virtual & Real Camera Hub (/dev/video0)
// Feeds Kitty Studio Canvas / Real Webcam / Local Video / Screen Share
// directly into Linux /dev/video0 via unkernel's CameraSource API!
// ==========================================================================
import { rgbaToYuyv, rgbaToNv12, rgbaToI420 } from "/unkernel/dist/web.mjs";

export class VirtualCameraHub {
  constructor({ onStateChange } = {}) {
    this.mode = "studio"; // "studio" | "webcam" | "video" | "screen"
    this.statusText = "Kitty Studio (Built-in)";
    this.streaming = false;
    this.streamFormat = null;
    this.onStateChange = onStateChange || (() => {});

    this.canvas = document.createElement("canvas");
    this.canvas.width = 480;
    this.canvas.height = 360;
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });

    this.videoEl = document.createElement("video");
    this.videoEl.muted = true;
    this.videoEl.playsInline = true;
    this.videoEl.autoplay = true;
    this.mediaStream = null;
    this.videoBlobUrl = null;

    this.frameCount = 0;
    this.t0 = performance.now();

    // Preload real Evision logo & real QR sample for Kitty Studio canvas
    this.logoImg = new Image();
    this.logoImg.src = "/evision-logo.png";
    this.qrImg = new Image();
    this.qrImg.src = "/sample-qr.png";
  }

  // Returns the unkernel CameraSource object passed to createKernel({ camera })
  asCameraSource() {
    return {
      onStream: (format) => {
        this.streaming = Boolean(format);
        this.streamFormat = format;
        this._emit();
      },
      read: (out, format) => {
        return this._readFrame(out, format);
      },
    };
  }

  _emit() {
    this.onStateChange({
      mode: this.mode,
      statusText: this.statusText,
      streaming: this.streaming,
      format: this.streamFormat,
    });
  }

  _stopActiveMedia() {
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      this.mediaStream = null;
    }
    if (this.videoBlobUrl) {
      URL.revokeObjectURL(this.videoBlobUrl);
      this.videoBlobUrl = null;
    }
    this.videoEl.srcObject = null;
    this.videoEl.removeAttribute("src");
  }

  useStudio() {
    this._stopActiveMedia();
    this.mode = "studio";
    this.statusText = "Kitty Studio (Built-in)";
    this._emit();
  }

  async useWebcam() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Webcam requires HTTPS or localhost/secure origin.");
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
      audio: false,
    });
    this._stopActiveMedia();
    this.mediaStream = stream;
    this.videoEl.srcObject = stream;
    this.videoEl.loop = false;
    await this.videoEl.play();
    const label = stream.getVideoTracks()[0]?.label || "Webcam";
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (this.mode === "webcam") this.useStudio();
    });
    this.mode = "webcam";
    this.statusText = `Webcam (${label.slice(0, 26)})`;
    this._emit();
  }

  async useScreenShare() {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error("Screen Share is not available in this browser context.");
    }
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 20 } },
      audio: false,
    });
    this._stopActiveMedia();
    this.mediaStream = stream;
    this.videoEl.srcObject = stream;
    this.videoEl.loop = false;
    await this.videoEl.play();
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (this.mode === "screen") this.useStudio();
    });
    this.mode = "screen";
    this.statusText = "Screen Share (Live)";
    this._emit();
  }

  async useVideoFile(file) {
    if (!file) return;
    this._stopActiveMedia();
    const url = URL.createObjectURL(file);
    this.videoBlobUrl = url;
    this.videoEl.src = url;
    this.videoEl.loop = true;
    await this.videoEl.play();
    this.mode = "video";
    this.statusText = `Video (${file.name.slice(0, 24)})`;
    this._emit();
  }

  _readFrame(out, format) {
    const w = format.width || 480;
    const h = format.height || 360;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    const ctx = this.ctx;
    if ((this.mode === "webcam" || this.mode === "video" || this.mode === "screen") && this.videoEl.readyState >= 2) {
      this._drawVideoCover(ctx, w, h, this.mode === "webcam");
    } else {
      this._drawKittyStudio(ctx, w, h);
    }

    const rgba = ctx.getImageData(0, 0, w, h).data;
    if (format.pixelFormat === "YUYV") {
      rgbaToYuyv(rgba, w, h, out);
    } else if (format.pixelFormat === "NV12") {
      rgbaToNv12(rgba, w, h, out);
    } else if (format.pixelFormat === "I420") {
      rgbaToI420(rgba, w, h, out);
    } else {
      return false;
    }
    return true;
  }

  _drawVideoCover(ctx, w, h, mirror) {
    const vw = this.videoEl.videoWidth || w;
    const vh = this.videoEl.videoHeight || h;
    const scale = Math.max(w / vw, h / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const dx = (w - dw) / 2;
    const dy = (h - dh) / 2;

    ctx.save();
    if (mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.videoEl, dx, dy, dw, dh);
    ctx.restore();
  }

  _drawKittyStudio(ctx, w, h) {
    const t = (performance.now() - this.t0) / 1000;
    this.frameCount++;

    // Rich animated studio gradient backdrop
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#101633");
    bg.addColorStop(0.55, "#1e1b4b");
    bg.addColorStop(1, "#311042");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Subtle moving synthwave horizon grid
    ctx.strokeStyle = "rgba(129, 140, 248, 0.24)";
    ctx.lineWidth = 1;
    const gridOffset = (t * 42) % 36;
    for (let x = -36; x < w + 36; x += 36) {
      ctx.beginPath();
      ctx.moveTo(x + gridOffset, h * 0.56);
      ctx.lineTo((x - w / 2) * 1.9 + w / 2, h);
      ctx.stroke();
    }
    for (let y = h * 0.58; y < h; y += 22) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // Floating colorful geometric shapes (great for Cartoon, Neon, Thermal, Motion Trails!)
    const orbs = [
      { cx: w * (0.2 + 0.14 * Math.sin(t * 1.4)), cy: h * (0.26 + 0.12 * Math.cos(t * 1.1)), r: 28, c: "#38bdf8" },
      { cx: w * (0.76 + 0.13 * Math.cos(t * 1.7)), cy: h * (0.72 + 0.12 * Math.sin(t * 1.3)), r: 24, c: "#f472b6" },
      { cx: w * (0.5 + 0.28 * Math.sin(t * 0.9 + 2)), cy: h * (0.82 + 0.08 * Math.cos(t * 2.1)), r: 20, c: "#4ade80" },
    ];
    for (const o of orbs) {
      ctx.fillStyle = o.c;
      ctx.beginPath();
      ctx.arc(o.cx, o.cy, o.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    // Bouncing official Evision Kitty-Flask logo!
    const bounce = Math.abs(Math.sin(t * 2.6));
    const kx = w * 0.30 + Math.sin(t * 1.15) * (w * 0.11);
    const ky = h * 0.50 - bounce * (h * 0.18);
    const size = Math.min(w, h) * 0.44;
    if (this.logoImg.complete && this.logoImg.naturalWidth > 0) {
      ctx.save();
      ctx.translate(kx, ky);
      ctx.rotate(Math.sin(t * 2.2) * 0.12);
      ctx.drawImage(this.logoImg, -size / 2, -size / 2, size, size);
      ctx.restore();
    }

    // Orbiting scannable QR card on the right (real evision repo QR!)
    const qrSize = Math.round(Math.min(w, h) * 0.34);
    const qx = w * 0.74 + Math.cos(t * 1.0) * 14 - qrSize / 2;
    const qy = h * 0.36 + Math.sin(t * 1.4) * 18 - qrSize / 2;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(qx - 8, qy - 8, qrSize + 16, qrSize + 16);
    if (this.qrImg.complete && this.qrImg.naturalWidth > 0) {
      ctx.drawImage(this.qrImg, qx, qy, qrSize, qrSize);
    }

    // Crisp HUD pill top-left showing real-time /dev/video0 clock
    ctx.fillStyle = "rgba(10, 14, 28, 0.74)";
    ctx.fillRect(10, 10, 212, 26);
    ctx.fillStyle = "#4ade80";
    ctx.beginPath();
    ctx.arc(22, 23, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    const secStr = t.toFixed(1).padStart(5, " ");
    ctx.fillText(`V4L2 /dev/video0  ${secStr}s`, 34, 27);
  }
}
