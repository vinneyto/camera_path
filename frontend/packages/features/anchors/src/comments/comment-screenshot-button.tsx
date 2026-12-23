import { Button } from "@camera-path/ui-kit";
import { Camera } from "lucide-react";

export function CommentScreenshotButton({
  disabled,
  onCapture,
}: {
  disabled: boolean;
  onCapture: () => void;
}) {
  return (
    <Button
      aria-label="Screenshot"
      type="button"
      variant="outline"
      size="icon"
      className="shrink-0 rounded-full"
      disabled={disabled}
      // Keep an already focused textarea from blurring on a touch or click.
      onPointerDown={(event) => event.preventDefault()}
      onClick={(event) => {
        onCapture();
        // Hand focus back in the activation gesture, including on mobile.
        event.currentTarget.form
          ?.querySelector("textarea")
          ?.focus({ preventScroll: true });
      }}
    >
      <Camera aria-hidden="true" className="size-4" />
    </Button>
  );
}
