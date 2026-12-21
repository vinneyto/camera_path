"use client";
import { Button } from "./button";

export function SceneComparison({
  before,
  disabled,
  onChange,
}: {
  before: boolean;
  disabled: boolean;
  onChange: (side: "before" | "after") => void;
}) {
  return (
    <div
      role="group"
      aria-label="Scene comparison"
      className="inline-flex items-center gap-1 rounded-xl border bg-background/80 p-1 shadow-sm backdrop-blur-md"
    >
      <Button
        type="button"
        size="sm"
        variant={before ? "secondary" : "ghost"}
        aria-pressed={before}
        disabled={disabled}
        onClick={() => onChange("before")}
      >
        Before
      </Button>
      <Button
        type="button"
        size="sm"
        variant={before ? "ghost" : "secondary"}
        aria-pressed={!before}
        disabled={disabled}
        onClick={() => onChange("after")}
      >
        After
      </Button>
    </div>
  );
}
