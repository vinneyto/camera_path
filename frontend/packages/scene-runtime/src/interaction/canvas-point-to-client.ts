import type { CanvasCssPoint } from "../viewport/viewport-canvas-selection";

export function canvasPointToClient(
  canvas: HTMLCanvasElement,
  point: CanvasCssPoint,
) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
    throw new TypeError("Expected finite canvas CSS coordinates.");
  const rect = canvas.getBoundingClientRect();
  if (
    point.x < 0 ||
    point.x >= rect.width ||
    point.y < 0 ||
    point.y >= rect.height
  )
    return null;
  const clientX = rect.left + point.x;
  const clientY = rect.top + point.y;
  if (canvas.ownerDocument.elementFromPoint(clientX, clientY) !== canvas)
    return null;
  return { rect, clientX, clientY };
}
