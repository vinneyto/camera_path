import { MessageSquare } from "lucide-react";
import type { CSSProperties } from "react";
import { ANCHOR_ICON_SIZE, ANCHOR_ICON_STROKE_WIDTH } from "../constants";

// The rounded body and tip use the MapPin silhouette, expressed as matching
// cubic segments so the path can interpolate to the circular comment body.
const ANCHOR_PATH =
  "M20 10 C20 14.993 14.461 20.193 12.601 21.799 C12.25 22.064 11.75 22.064 11.399 21.799 C9.539 20.193 4 14.993 4 10 C4 5.582 7.582 2 12 2 C16.418 2 20 5.582 20 10 Z";
const COMMENT_PATH =
  "M20 10 C20 14.188 16.789 17.662 12.601 17.977 C12.201 18.008 11.799 18.008 11.399 17.977 C7.211 17.662 4 14.188 4 10 C4 5.582 7.582 2 12 2 C16.418 2 20 5.582 20 10 Z";
const COMMENT_ICON_SIZE = (16 * 24) / ANCHOR_ICON_SIZE;

export function MarkerGlyph({
  kind,
  hovered = false,
  highlighted = false,
  selected = false,
}: {
  kind: "anchor" | "comment";
  hovered?: boolean;
  highlighted?: boolean;
  selected?: boolean;
}) {
  const anchor = kind === "anchor";
  const path = anchor ? ANCHOR_PATH : COMMENT_PATH;
  const body = anchor
    ? "var(--app-accent)"
    : hovered
      ? "oklch(from var(--primary) calc(l - 0.06) c h)"
      : "var(--primary)";
  const outlined = !anchor && selected;
  const stroke = anchor && highlighted ? "var(--foreground)" : body;
  return (
    <svg
      aria-hidden="true"
      data-marker-glyph={kind}
      viewBox="0 0 24 24"
      strokeWidth={ANCHOR_ICON_STROKE_WIDTH}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="pointer-events-none absolute left-1/2 -translate-x-1/2 overflow-visible drop-shadow-sm transition-[bottom] duration-150 ease-out motion-reduce:transition-none"
      style={{
        width: ANCHOR_ICON_SIZE,
        height: ANCHOR_ICON_SIZE,
        // The anchor tip sits at the projected position; the ordinary comment
        // is centered on it. Animate that alignment together with the shape.
        bottom: anchor ? 0 : -(ANCHOR_ICON_SIZE * 14) / 24,
      }}
    >
      <path
        d={path}
        fill={body}
        stroke={stroke}
        style={
          {
            d: `path("${path}")`,
            // Center the stroke on the filled silhouette and paint the fill
            // over its inner half. The outer edge extends two CSS pixels.
            ...(outlined && {
              paintOrder: "stroke fill",
              stroke: "var(--ring)",
              strokeWidth:
                ANCHOR_ICON_STROKE_WIDTH + (4 * 24) / ANCHOR_ICON_SIZE,
            }),
          } as CSSProperties
        }
        className="transition-[d,fill,stroke] duration-150 ease-out motion-reduce:transition-none"
      />
      <circle
        cx={12}
        cy={10}
        r={3}
        fill={body}
        stroke="var(--app-accent-contrast)"
        opacity={anchor ? 1 : 0}
        className="transition-[opacity,fill,stroke] duration-150 motion-reduce:transition-none"
      />
      <MessageSquare
        x={12 - COMMENT_ICON_SIZE / 2}
        y={10 - COMMENT_ICON_SIZE / 2}
        size={COMMENT_ICON_SIZE}
        fill="none"
        stroke="var(--primary-foreground)"
        opacity={anchor ? 0 : 1}
        className="transition-opacity duration-150 motion-reduce:transition-none"
      />
    </svg>
  );
}
