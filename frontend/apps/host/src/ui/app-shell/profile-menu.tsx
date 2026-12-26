"use client";
import { Button, Modal, Tooltip } from "@camera-path/ui-kit";
import { UserRound } from "lucide-react";
import { useState } from "react";
import { ProfileSettingsSections } from "./profile-settings-sections";

export function ProfileMenu({ showLabel = false }: { showLabel?: boolean }) {
  const [open, setOpen] = useState(false);
  const modal = (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title="Profile & settings"
      contentClassName="flex max-w-2xl flex-col overflow-hidden rounded-2xl p-4 sm:p-6"
      trigger={
        <Button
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
      <ProfileSettingsSections />
    </Modal>
  );
  return showLabel ? (
    modal
  ) : (
    <Tooltip label="Profile & settings">{modal}</Tooltip>
  );
}
