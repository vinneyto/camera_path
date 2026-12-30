import type { CommentStroke } from "@camera-path/types/api";
import { paintAnnotationBrush } from "./paint-annotation-brush";

/** V1 replay in CSS space, independently scaled to fill the target raster. */
export function paintAnnotationStrokes(
  context: CanvasRenderingContext2D,
  cssWidth: number,
  cssHeight: number,
  strokes: readonly CommentStroke[],
) {
  context.save();
  context.setTransform(
    context.canvas.width / cssWidth,
    0,
    0,
    context.canvas.height / cssHeight,
    0,
    0,
  );
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const { color, width_css_px, points, width_factors } of strokes) {
    const origin = points[0];
    if (!origin) continue;
    if (width_factors?.length === points.length) {
      context.fillStyle = color;
      paintAnnotationBrush(
        context,
        cssWidth,
        cssHeight,
        points,
        width_factors,
        width_css_px,
      );
      continue;
    }
    context.beginPath();
    if (points.length === 1) {
      context.fillStyle = color;
      context.arc(
        origin[0] * cssWidth,
        origin[1] * cssHeight,
        width_css_px / 2,
        0,
        Math.PI * 2,
      );
      context.fill();
    } else {
      context.strokeStyle = color;
      context.lineWidth = width_css_px;
      context.moveTo(origin[0] * cssWidth, origin[1] * cssHeight);
      for (let index = 1; index < points.length; index++) {
        const [u, v] = points[index];
        context.lineTo(u * cssWidth, v * cssHeight);
      }
      context.stroke();
    }
  }
  context.restore();
}
