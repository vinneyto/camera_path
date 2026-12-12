"use client";

import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAuthMethod } from "@camera-path/api/identity/use-auth-method";
import { Button, Input } from "@camera-path/ui-kit";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ProfileControl } from "./profile-control";

export function ChangePasswordPage() {
  const auth = useAuth();
  const method = useAuthMethod();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (method.data !== "password" || !auth.canEdit || auth.pending) return;
    setError("");
    setSaved(false);
    if (current === password) {
      setError("Choose a different password.");
      return;
    }
    try {
      await auth.changePassword({
        current_password: current,
        new_password: password,
      });
      setCurrent("");
      setPassword("");
      setSaved(true);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) {
        setCurrent("");
        setPassword("");
      }
      setError(
        reason instanceof ApiError && reason.status === 400
          ? "Check your current password and try again."
          : reason instanceof ApiError && reason.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : "Could not change the password. Try again.",
      );
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-5 px-5 py-12">
      <h1 className="text-xl font-semibold">Change password</h1>
      {method.data === "authentik" ? (
        <p className="text-sm text-muted-foreground">
          Manage your password in Authentik.
        </p>
      ) : !method.data && method.isError ? (
        <p role="alert">
          Could not load the sign-in method. Reload to try again.
        </p>
      ) : !method.data ? (
        <p role="status">Checking the sign-in method…</p>
      ) : auth.loading ? (
        <p role="status">Checking your session…</p>
      ) : auth.canEdit ? (
        <form className="space-y-4" method="post" onSubmit={submit}>
          <label className="block space-y-2 text-sm">
            <span>Current password</span>
            <Input
              type="password"
              autoComplete="current-password"
              required
              maxLength={1024}
              value={current}
              disabled={auth.pending}
              onChange={(event) => {
                setCurrent(event.target.value);
                setSaved(false);
              }}
            />
          </label>
          <label className="block space-y-2 text-sm">
            <span>New password</span>
            <Input
              type="password"
              autoComplete="new-password"
              required
              minLength={8}
              maxLength={1024}
              value={password}
              disabled={auth.pending}
              onChange={(event) => {
                setPassword(event.target.value);
                setSaved(false);
              }}
            />
          </label>
          {saved && <p role="status">Password changed.</p>}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" disabled={auth.pending}>
            {auth.pending ? "Saving…" : "Save password"}
          </Button>
        </form>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Sign in to change your password.
          </p>
          <div>
            <ProfileControl />
          </div>
        </>
      )}
      <Link
        href="/"
        className="text-sm text-primary underline underline-offset-4"
      >
        Back to Camera Path
      </Link>
    </main>
  );
}
