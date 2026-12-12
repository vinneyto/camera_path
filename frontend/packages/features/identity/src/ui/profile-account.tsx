"use client";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { Button, useModalClose } from "@camera-path/ui-kit";
import { LogOut } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { ApiKeysPanel } from "./api-keys-panel";
import { TelegramLinkPanel } from "./telegram-link-panel";

export function ProfileAccount({
  allowLocalCredentials,
}: {
  allowLocalCredentials: boolean;
}) {
  const auth = useAuth();
  const closeModal = useModalClose();
  const [showKeys, setShowKeys] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-lg bg-muted/60 px-3 py-2.5">
        <p className="break-all text-xs font-medium">{auth.username}</p>
        <p className="mt-1 text-[11px] text-muted-foreground">Editor account</p>
      </div>
      <Button
        className="self-start"
        size="sm"
        variant="outline"
        aria-expanded={showKeys}
        onClick={() => setShowKeys(!showKeys)}
      >
        API keys
      </Button>
      {showKeys && <ApiKeysPanel />}
      {allowLocalCredentials && (
        <>
          <TelegramLinkPanel />
          <Link
            href="/change-password"
            onNavigate={closeModal}
            className="self-start text-sm text-primary underline underline-offset-4"
          >
            Change password
          </Link>
        </>
      )}
      <Button
        className="self-start"
        size="sm"
        variant="ghost"
        disabled={auth.pending}
        onClick={() => void auth.logout()}
      >
        <LogOut className="size-3.5" />
        Sign out
      </Button>
      {auth.error && (
        <p className="text-xs text-destructive" role="alert">
          {auth.error.message}
        </p>
      )}
    </div>
  );
}
