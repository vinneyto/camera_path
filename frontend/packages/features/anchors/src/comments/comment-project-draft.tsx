"use client";

import { Button } from "@camera-path/ui-kit";
import { Link2, X } from "lucide-react";

export function CommentProjectDraft({
  name,
  locked,
  onRemove,
}: {
  name: string;
  locked: boolean;
  onRemove: () => void;
}) {
  return (
    <div
      role="group"
      aria-label="Pending project link"
      className="flex min-w-0 items-center gap-2 rounded-md bg-muted/50 px-2 text-xs"
    >
      <Link2 aria-hidden="true" className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="shrink-0"
        aria-label="Remove project link"
        disabled={locked}
        onClick={onRemove}
      >
        <X aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
