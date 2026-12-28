import type { ViewportVignette } from "@camera-path/types/api";
import { DEFAULT_VIEWPORT_VIGNETTE } from "@camera-path/types/viewport-appearance-defaults";

// A renderer-independent, final screen layer: keep its pixels out of lighting,
// intermediate render targets, picking and DOM controls. Capture uses this
// same bitmap, not a second approximation of the vignette.
export class ViewportVignetteLayer {
  private mask?: HTMLCanvasElement;
  private current?: ViewportVignette;

  constructor(private readonly viewport: HTMLCanvasElement) {}

  show(vignette: ViewportVignette | undefined) {
    if (this.current === vignette) return this.mask;
    this.current = vignette;
    const { enabled, size, intensity, softness, tint } = {
      ...DEFAULT_VIEWPORT_VIGNETTE,
      ...vignette,
    };
    if (!enabled || size === 0 || intensity === 0) {
      this.mask?.remove();
      this.mask = undefined;
      return;
    }

    const mask =
      this.mask ?? this.viewport.ownerDocument.createElement("canvas");
    const side = 256;
    mask.width = mask.height = side;
    const context = mask.getContext("2d");
    if (!context) return;
    // Independent normalized axes give the same mask coverage on portrait,
    // landscape and high-DPR canvases. r=1 reaches the middle of any edge.
    const center = side / 2;
    const inner = 1 - size;
    const falloff = size * (0.1 + 1.6 * softness);
    const gradient = context.createRadialGradient(
      center,
      center,
      inner * center,
      center,
      center,
      (inner + falloff) * center,
    );
    for (let stop = 0; stop <= 12; stop++) {
      const x = stop / 12;
      const smooth = x * x * (3 - 2 * x);
      const alpha = Math.round(smooth * intensity * 255)
        .toString(16)
        .padStart(2, "0");
      gradient.addColorStop(x, `${tint}${alpha}`);
    }
    context.fillStyle = gradient;
    context.fillRect(0, 0, side, side);
    if (!this.mask) {
      mask.setAttribute("aria-hidden", "true");
      Object.assign(mask.style, {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        pointerEvents: "none",
      });
      this.viewport.after(mask);
      this.mask = mask;
    }
    return mask;
  }

  dispose() {
    this.mask?.remove();
    this.mask = undefined;
    this.current = undefined;
  }
}
