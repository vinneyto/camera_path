"use client";
import { Button, Modal, Tooltip } from "@camera-path/ui-kit";
import { UserRound } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { ProfileSettingsSections } from "./profile-settings-sections";

export function ProfileMenu({
  showLabel = false,
  triggerRef,
  fallbackFocusRef,
  onOpenChange,
}: {
  showLabel?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(
    null,
  );
  const returnFocus = useRef<HTMLButtonElement>(null);
  const modal = (
    <Modal
      open={open}
      onOpenChange={(next) => {
        const fallback = fallbackFocusRef?.current;
        // The original trigger may be on the other side of a shell breakpoint.
        returnFocus.current =
          !next && fallback?.getClientRects().length ? fallback : null;
        setOpen(next);
        onOpenChange?.(next);
      }}
      returnFocusRef={returnFocus}
      title="Profile & settings"
      titleLeading={
        <div ref={setHeaderActions} className="shrink-0 empty:hidden" />
      }
      contentClassName="flex max-w-2xl flex-col overflow-hidden rounded-2xl p-4 sm:p-6"
      trigger={
        <Button
          ref={triggerRef}
          aria-label="Profile & settings"
          size={showLabel ? "default" : "icon"}
          variant="ghost"
          className={
            showLabel ? "h-10 flex-1 justify-start gap-3 px-3" : undefined
          }
        >
          <UserRound className="size-4" />
          {showLabel && "Profile & settings"}
        </Button>
      }
    >
      <ProfileSettingsSections headerActions={headerActions} />
    </Modal>
  );
  return showLabel ? (
    modal
  ) : (
    <Tooltip label="Profile & settings">{modal}</Tooltip>
  );
}
