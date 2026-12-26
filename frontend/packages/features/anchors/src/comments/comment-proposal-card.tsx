"use client";

import { Button } from "@camera-path/ui-kit";
import type { CommentProposalVersion } from "@camera-path/types/api";

export function CommentProposalCard({
  version,
  selected,
  latest,
  disabled,
  onSelect,
}: {
  version: CommentProposalVersion;
  selected: boolean;
  latest: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <div
      className={`min-w-0 rounded-lg border px-3 py-2 ${selected ? "border-ring bg-ring/5" : "bg-muted/25"}`}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <p className="text-xs font-semibold">Proposal v{version.number}</p>
        <span className="text-xs text-muted-foreground">
          {latest ? "Latest · " : ""}
          {version.state === "pending"
            ? "Unapplied"
            : version.state === "applied"
              ? "Applied"
              : "Conflict"}
        </span>
      </div>
      <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm">
        {version.summary}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="mt-2"
        disabled={disabled}
        aria-pressed={selected}
        onClick={onSelect}
      >
        Select v{version.number}
      </Button>
    </div>
  );
}
