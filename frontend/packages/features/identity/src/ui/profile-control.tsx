"use client";
import { ProfileAccount } from "./profile-account";
import { UserRound } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAuthMethod } from "@camera-path/api/identity/use-auth-method";
import { Button, Input, Modal } from "@camera-path/ui-kit";
import { AuthentikSignIn } from "./authentik-sign-in";

export function ProfileControl() {
  const auth = useAuth();
  const method = useAuthMethod();
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [resendSeconds, setResendSeconds] = useState(0);
  const [expiresSeconds, setExpiresSeconds] = useState(0);
  useEffect(() => {
    if (!auth.challenge) return;
    const started = Date.now();
    const update = () => {
      const elapsed = Math.floor((Date.now() - started) / 1000);
      setResendSeconds(Math.max(0, auth.challenge!.resend_after - elapsed));
      setExpiresSeconds(Math.max(0, auth.challenge!.expires_in - elapsed));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [auth.challenge]);
  const [password, setPassword] = useState("");
  const telegram = auth.challenge?.delivery_channel === "telegram";
  const codeLabel = telegram ? "Telegram code" : "Email code";
  const trigger = (
    <Button
      aria-label="Sign in"
      className="h-9 px-3"
      disabled={auth.loading || auth.pending || method.data !== "password"}
      size="sm"
      title={auth.username ? `Profile: ${auth.username}` : "Sign in"}
      variant="outline"
    >
      <UserRound className="size-4" />
      Sign in
    </Button>
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (method.data !== "password") return;
    try {
      if (auth.challenge) {
        await auth.verify(code);
        setCode("");
        setOpen(false);
      } else if (await auth.login(username, password)) setOpen(false);
      setPassword("");
    } catch {
      setPassword("");
    }
  }

  if (auth.canEdit) {
    return (
      <ProfileAccount allowLocalCredentials={method.data === "password"} />
    );
  }
  if (!auth.loading && method.data === "authentik") return <AuthentikSignIn />;
  if (!method.data && method.isError) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-destructive" role="alert">
          Could not load the sign-in method.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={method.isFetching}
          onClick={() => void method.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }

  return (
    <Modal
      open={open && method.data === "password"}
      onOpenChange={(next) => {
        if (auth.pending) return;
        setOpen(next);
        if (!next) {
          setPassword("");
          setCode("");
          auth.cancelLogin();
        }
      }}
      title="Editor sign in"
      trigger={trigger}
    >
      <form onSubmit={submit} className="space-y-4">
        {auth.challenge ? (
          <div className="space-y-3">
            <p className="text-xs">
              Enter the code sent to {telegram ? "Telegram" : "your email"}.{" "}
              Expires in {expiresSeconds}s.
            </p>
            <Input
              aria-label={codeLabel}
              placeholder={codeLabel}
              required
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              className="h-10 text-base md:h-8 md:text-xs"
              onChange={(event) => setCode(event.target.value)}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={
                auth.pending || resendSeconds > 0 || expiresSeconds === 0
              }
              onClick={() => {
                setCode("");
                void auth.resend().catch(() => {});
              }}
            >
              {resendSeconds > 0
                ? `Resend in ${resendSeconds}s`
                : "Resend code"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={auth.pending}
              onClick={() => {
                setCode("");
                auth.cancelLogin();
              }}
            >
              Start again
            </Button>
          </div>
        ) : (
          <>
            <Input
              aria-label="Email"
              placeholder="Email"
              type="email"
              autoComplete="username"
              className="h-10 text-base md:h-8 md:text-xs"
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
            <Input
              aria-label="Password"
              placeholder="Password"
              type="password"
              autoComplete="current-password"
              className="h-10 text-base md:h-8 md:text-xs"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </>
        )}
        <div className="flex gap-2">
          <Button
            type="submit"
            disabled={
              auth.pending || (!!auth.challenge && expiresSeconds === 0)
            }
            size="sm"
          >
            {auth.pending
              ? "Signing in…"
              : auth.challenge
                ? "Verify code"
                : "Sign in"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={auth.pending}
            onClick={() => {
              setOpen(false);
              setPassword("");
              setCode("");
              auth.cancelLogin();
            }}
          >
            Cancel
          </Button>
        </div>
        {auth.error && (
          <p className="text-xs text-destructive" role="alert">
            {auth.error.message}
          </p>
        )}
      </form>
    </Modal>
  );
}
