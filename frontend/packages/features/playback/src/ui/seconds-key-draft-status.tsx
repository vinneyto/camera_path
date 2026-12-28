"use client";
import { Button } from "@camera-path/ui-kit";

export function SecondsKeyDraftStatus({
  notice,
  active,
  rebase,
  discard,
}: {
  notice: string | null;
  active: boolean;
  rebase?: () => void;
  discard: () => void;
}) {
  if (!active && !notice) return null;
  return (
    <div className="space-y-1">
      {notice && <p role="status">{notice}</p>}
      {rebase && (
        <Button type="button" size="sm" variant="outline" onClick={rebase}>
          Rebase draft
        </Button>
      )}
      {active && (
        <Button type="button" size="sm" variant="ghost" onClick={discard}>
          Discard draft
        </Button>
      )}
    </div>
  );
}
