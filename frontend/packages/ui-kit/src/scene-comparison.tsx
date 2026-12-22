"use client";
import { Button } from "./button";

const sideClass =
  "text-muted-foreground aria-pressed:bg-black aria-pressed:text-white aria-pressed:hover:bg-black aria-pressed:hover:text-white aria-pressed:disabled:opacity-100 [.dark_&]:aria-pressed:bg-white [.dark_&]:aria-pressed:text-black [.dark_&]:aria-pressed:hover:bg-white [.dark_&]:aria-pressed:hover:text-black";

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
        variant="ghost"
        className={sideClass}
        aria-pressed={before}
        disabled={disabled}
        onClick={() => onChange("before")}
      >
        Before
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={sideClass}
        aria-pressed={!before}
        disabled={disabled}
        onClick={() => onChange("after")}
      >
        After
      </Button>
    </div>
  );
}
