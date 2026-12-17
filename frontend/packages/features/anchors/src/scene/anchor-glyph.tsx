import { MapPin } from "lucide-react";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { ANCHOR_ICON_SIZE, ANCHOR_ICON_STROKE_WIDTH } from "../constants";

export function AnchorGlyph({ colorClass }: { colorClass: string }) {
  return (
    <MapPin
      aria-hidden
      className={cn(
        "pointer-events-none absolute bottom-0 left-0 -translate-x-1/2 drop-shadow-sm transition-colors",
        colorClass,
      )}
      style={{ width: ANCHOR_ICON_SIZE, height: ANCHOR_ICON_SIZE }}
      strokeWidth={ANCHOR_ICON_STROKE_WIDTH}
    />
  );
}
