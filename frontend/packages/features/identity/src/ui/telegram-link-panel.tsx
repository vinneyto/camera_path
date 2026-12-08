"use client";

import {
  beginTelegramLink,
  challengeTelegramChange,
  confirmTelegramLink,
  unlinkTelegram,
  useGetTelegramLink,
} from "@camera-path/api/client/generated/client";
import type {
  ChallengeResponse,
  TelegramLinkResponse,
} from "@camera-path/types/api";
import { Button, Input } from "@camera-path/ui-kit";
import { useState, type FormEvent } from "react";

type Action = "link" | "unlink";
type Flow =
  | { step: "password"; action: Action }
  | { step: "verify"; action: Action; challenge: ChallengeResponse }
  | { step: "confirm"; link: TelegramLinkResponse };

export function TelegramLinkPanel() {
  const status = useGetTelegramLink({ query: { gcTime: 0, retry: false } });
  const account = status.data?.data;
  const [flow, setFlow] = useState<Flow | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!account?.available) return null;

  function select(action: Action) {
    setError(null);
    setFlow({ step: "password", action });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!flow || pending) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const code = String(values.get("code") ?? "");
    setPending(true);
    setError(null);

    try {
      if (flow.step === "password") {
        const password = String(values.get("password") ?? "");
        form.reset();
        const response = await challengeTelegramChange({ password });
        if (response.status === 200) {
          setFlow({
            step: "verify",
            action: flow.action,
            challenge: response.data,
          });
        }
      } else if (flow.step === "verify") {
        const request = { challenge_id: flow.challenge.challenge_id, code };
        if (flow.action === "unlink") {
          await unlinkTelegram(request);
          setFlow(null);
          await status.refetch();
        } else {
          const response = await beginTelegramLink(request);
          if (response.status === 200) {
            setFlow({ step: "confirm", link: response.data });
          }
        }
      } else {
        await confirmTelegramLink({ token: flow.link.token, code });
        setFlow(null);
        await status.refetch();
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Telegram linking failed.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label="Telegram" className="space-y-2 border-t pt-3">
      {account.identity && (
        <p className="break-all text-xs">
          Telegram{" "}
          {account.identity.username
            ? "@" + account.identity.username
            : account.identity.external_user_id}
        </p>
      )}
      {flow ? (
        <form key={flow.step} className="space-y-2" onSubmit={submit}>
          {flow.step === "password" ? (
            <Input
              aria-label="Confirm password"
              placeholder="Confirm password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              disabled={pending}
            />
          ) : (
            <>
              {flow.step === "confirm" ? (
                <p className="text-xs">
                  <a
                    className="underline"
                    href={flow.link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open Telegram and press Start
                  </a>
                  . Enter the linking code here within five minutes.
                </p>
              ) : (
                <p className="text-xs">
                  Enter the code sent to{" "}
                  {flow.challenge.delivery_channel === "telegram"
                    ? "Telegram"
                    : "your email"}
                  .
                </p>
              )}
              <Input
                aria-label="Verification code"
                placeholder="Verification code"
                name="code"
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                disabled={pending}
              />
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={pending}>
              {flow.step === "password" ? "Send code" : "Confirm"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setFlow(null);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => select("link")}>
            {account.identity ? "Replace Telegram" : "Link Telegram"}
          </Button>
          {account.identity && account.can_unlink && (
            <Button size="sm" variant="ghost" onClick={() => select("unlink")}>
              Unlink
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
