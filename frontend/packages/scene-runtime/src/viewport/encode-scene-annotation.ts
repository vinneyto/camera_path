import type {
  CommentAnnotationCreate,
  CommentStroke,
} from "@camera-path/types/api";
import { paintAnnotationStrokes } from "./paint-annotation-strokes";
import type { CapturedSceneFrame } from "./viewport-frame-capture";

export function encodeSceneAnnotation(
  frame: CapturedSceneFrame,
  strokes: CommentStroke[],
): CommentAnnotationCreate {
  // Only the image and replay metadata are serialized. Marker DOM snapshots
  // are presentation-only and never enter the PNG/thumbnail or request body.
  const {
    pixels,
    css_width,
    css_height,
    view_matrix,
    projection_matrix,
    ndc_depth,
  } = frame;
  const view = {
    css_width,
    css_height,
    view_matrix,
    projection_matrix,
    ndc_depth,
  };
  const canvas = pixels.ownerDocument.createElement("canvas");
  const prefix = "data:image/png;base64,";
  // Leave room for stroke metadata, text and the rest of the 4 MB JSON body.
  // The actual UTF-8 byte limit is checked again by the submission transport.
  for (const scale of [1, 0.75, 0.5, 0.35, 0.25]) {
    canvas.width = Math.max(1, Math.floor(pixels.width * scale));
    canvas.height = Math.max(1, Math.floor(pixels.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the screenshot.");
    context.drawImage(pixels, 0, 0, canvas.width, canvas.height);
    paintAnnotationStrokes(context, view.css_width, view.css_height, strokes);
    const url = canvas.toDataURL("image/png");
    if (!url.startsWith(prefix))
      throw new Error("Could not encode the screenshot.");
    const png = url.slice(prefix.length);
    if (png.length <= 3_500_000) {
      return {
        ...view,
        version: 1,
        raster_width: canvas.width,
        raster_height: canvas.height,
        strokes,
        png_base64: png,
      };
    }
  }
  throw new Error("This screenshot is too large to send.");
}
