"use client";

import {
  createApiKey,
  revokeApiKey,
  useListApiKeys,
  type createApiKeyResponse201,
} from "@camera-path/api/client/generated/client";
import { Button, Input } from "@camera-path/ui-kit";
import { useState, type FormEvent } from "react";

export function ApiKeysPanel() {
  const keys = useListApiKeys({ query: { gcTime: 0, retry: false } });
  const [issued, setIssued] = useState<createApiKeyResponse201["data"] | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const input = new FormData(form);
    const name = String(input.get("name") ?? "").trim();
    if (!name) {
      setError("Enter a key name.");
      return;
    }
    setBusy(true);
    setError(null);
    setCopied(false);
    setIssued(null);
    try {
      const role = input.get("role") === "worker" ? "worker" : "agent";
      const response = await createApiKey({ name, role });
      if (response.status === 201) {
        setIssued(response.data);
        form.reset();
        await keys.refetch();
      }
    } catch {
      setError("Could not issue an API key.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setError(null);
    try {
      await revokeApiKey(id);
      if (issued?.id === id) setIssued(null);
      await keys.refetch();
    } catch {
      setError("Could not revoke the API key.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.api_key);
      setCopied(true);
    } catch {
      setError("Select the API key to copy it manually.");
    }
  }

  return (
    <section aria-label="API keys" className="space-y-3 border-t pt-3">
      <form onSubmit={issue} className="space-y-2">
        <Input
          aria-label="Key name"
          name="name"
          placeholder="Key name"
          maxLength={100}
          autoComplete="off"
          required
        />
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Key role"
            name="role"
            className="h-8 rounded-md border bg-background px-2 text-xs"
          >
            <option value="agent">Agent</option>
            <option value="worker">Worker</option>
          </select>
          <Button type="submit" size="sm" disabled={busy || keys.isPending}>
            Create API key
          </Button>
        </div>
      </form>
      {issued && (
        <div className="space-y-2 rounded-md border p-2">
          <p className="text-xs">Copy this key now. It is shown only once.</p>
          <Input
            aria-label="New API key"
            className="font-mono"
            value={issued.api_key}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void copy()}
          >
            {copied ? "Copied" : "Copy key"}
          </Button>
        </div>
      )}
      {keys.data?.status === 200 && keys.data.data.length > 0 && (
        <ul className="space-y-1">
          {keys.data.data.map((key) => (
            <li
              key={key.id}
              className="flex items-center justify-between gap-2"
            >
              <span className="min-w-0 break-words text-xs">
                {key.name} · {key.role}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`Revoke ${key.name}`}
                disabled={busy}
                onClick={() => void revoke(key.id)}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      {keys.isPending && <p className="text-xs">Loading keys…</p>}
      {keys.data?.status === 200 && keys.data.data.length === 0 && (
        <p className="text-xs text-muted-foreground">No API keys yet.</p>
      )}
      {(error || keys.isError) && (
        <p role="alert" className="text-xs text-destructive">
          {error ?? "Could not load API keys."}
        </p>
      )}
    </section>
  );
}
