"use client";

import { startAuthentikSignIn } from "@camera-path/api/identity/start-authentik-sign-in";
import { Button } from "@camera-path/ui-kit";
import { UserRound } from "lucide-react";
import { useState } from "react";

export function AuthentikSignIn() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signIn() {
    setPending(true);
    setFailed(false);
    try {
      const { pathname, search } = window.location;
      const authorizeUrl = await startAuthentikSignIn(pathname + search);
      window.location.assign(authorizeUrl);
    } catch {
      setFailed(true);
      setPending(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button
        type="button"
        className="h-9 px-3"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => void signIn()}
      >
        <UserRound className="size-4" />
        {pending ? "Redirecting…" : "Sign in with Authentik"}
      </Button>
      {failed && (
        <p className="text-xs text-destructive" role="alert">
          Could not start sign-in. Try again.
        </p>
      )}
    </div>
  );
}
