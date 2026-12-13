"use client";
import { useUserSettingsActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useUserSettings } from "@camera-path/store";
import { Button } from "@camera-path/ui-kit";
import { PanelRightClose, PanelRightOpen } from "lucide-react";
import { DESKTOP_CHAT_PANEL_ID } from "../constants";

export function DesktopChatToggle() {
  const { canEdit } = useAuth();
  const { desktopChatVisible } = useUserSettings();
  const { toggleDesktopChatVisibility } = useUserSettingsActions();
  if (!canEdit) return null;

  const Icon = desktopChatVisible ? PanelRightClose : PanelRightOpen;
  const label = desktopChatVisible ? "Hide chat" : "Show chat";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="hidden shrink-0 md:inline-flex"
      aria-controls={DESKTOP_CHAT_PANEL_ID}
      aria-expanded={desktopChatVisible}
      aria-label={label}
      title={label}
      onClick={toggleDesktopChatVisibility}
    >
      <Icon aria-hidden="true" className="size-4" />
    </Button>
  );
}
