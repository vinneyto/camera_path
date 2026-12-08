"use client";

import {
  completeEditorPasswordReset,
  requestEditorPasswordReset,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { Button, Input } from "@camera-path/ui-kit";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ProfileControl } from "./profile-control";

export function PasswordRecoveryPage() {
  const { finishPasswordReset } = useAuth();
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState("");

  function clearProof() {
    setCurrentPassword("");
    setCode("");
    setPassword("");
    setConfirmation("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || complete) return;
    setError("");
    if (challenge && password !== confirmation) {
      setError("Passwords do not match.");
      return;
    }
    if (challenge && password === currentPassword) {
      setError("Choose a new password different from your current password.");
      return;
    }

    setPending(true);
    try {
      if (challenge) {
        await completeEditorPasswordReset({
          challenge_id: challenge,
          code,
          current_password: currentPassword,
          new_password: password,
        });
        clearProof();
        setChallenge(null);
        setEmail("");
        await finishPasswordReset();
        setComplete(true);
      } else {
        const response = await requestEditorPasswordReset({
          username: email.trim(),
          current_password: currentPassword,
        });
        if (response.status === 202) setChallenge(response.data.challenge_id);
      }
    } catch (reason) {
      setError(
        reason instanceof ApiError && reason.status === 400
          ? "The password or code is incorrect or expired. Try again or request a new code."
          : reason instanceof ApiError && reason.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : "Could not complete the request. Try again.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-5 px-5 py-12">
      <h1 className="text-xl font-semibold">Change your password</h1>
      {complete ? (
        <>
          <p role="status">Password saved. Sign in with your new password.</p>
          <div>
            <ProfileControl showPasswordRecovery={false} />
          </div>
        </>
      ) : (
        <form className="space-y-4" method="post" onSubmit={submit}>
          {challenge ? (
            <>
              <p role="status" className="text-sm text-muted-foreground">
                If the email and password match, you’ll receive a code through
                the configured second factor. The code expires in 5 minutes.
              </p>
              <label className="block space-y-2 text-sm">
                <span>Verification code</span>
                <Input
                  required
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]{8}"
                  maxLength={8}
                  value={code}
                  disabled={pending}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <label className="block space-y-2 text-sm">
                <span>New password</span>
                <Input
                  type="password"
                  required
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={1024}
                  value={password}
                  disabled={pending}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </label>
              <label className="block space-y-2 text-sm">
                <span>Confirm new password</span>
                <Input
                  type="password"
                  required
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={1024}
                  value={confirmation}
                  disabled={pending}
                  onChange={(event) => setConfirmation(event.target.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label className="block space-y-2 text-sm">
                <span>Editor email</span>
                <Input
                  type="email"
                  autoComplete="username"
                  required
                  maxLength={128}
                  value={email}
                  disabled={pending}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <label className="block space-y-2 text-sm">
                <span>Current or temporary password</span>
                <Input
                  type="password"
                  autoComplete="current-password"
                  required
                  maxLength={1024}
                  value={currentPassword}
                  disabled={pending}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                />
              </label>
              <p className="text-sm text-muted-foreground">
                If you lost your password, ask your administrator for a
                temporary password.
              </p>
            </>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending}>
              {pending
                ? "Please wait…"
                : challenge
                  ? "Save password"
                  : "Request code"}
            </Button>
            {challenge && (
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() => {
                  setChallenge(null);
                  clearProof();
                  setError("");
                }}
              >
                Start again
              </Button>
            )}
          </div>
        </form>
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
