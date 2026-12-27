"use client";

import { useAgentProviderSettings } from "@camera-path/actions/use-agent-provider-settings";
import type { AgentProviderSettings as Settings } from "@camera-path/api/resources/agent-provider-api";
import { agentProviderModels } from "@camera-path/api/resources/agent-provider-options";
import { Button, Input } from "@camera-path/ui-kit";
import { useId, useLayoutEffect, useRef, useState } from "react";

type Model = Settings["model"];

// Match the backend APIKey validator; only an empty field means no candidate.
const MAX_API_KEY_LENGTH = 4096;

export function AgentProviderSettings() {
  const { state, run, clearFeedback, retry } = useAgentProviderSettings();
  const id = useId();
  const password = useRef<HTMLInputElement>(null);
  const [draftModel, setDraftModel] = useState<Model>();
  const [hasCandidate, setHasCandidate] = useState(false);
  const [keyInvalid, setKeyInvalid] = useState(false);

  useLayoutEffect(() => {
    if (state.kind !== "ready") return;
    const input = password.current;
    return () => {
      if (input) input.value = "";
    };
  }, [state.kind]);

  function clearKey() {
    if (password.current) password.current.value = "";
    setHasCandidate(false);
    setKeyInvalid(false);
  }

  if (state.kind === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading agent provider settings…
      </p>
    );
  }
  if (state.kind !== "ready") {
    const message =
      state.kind === "denied"
        ? "Administrator access is required."
        : state.kind === "unavailable"
          ? "Agent provider settings are unavailable on this installation."
          : "Could not load agent provider settings.";
    return (
      <div className="space-y-3">
        <p role="alert" className="text-sm text-muted-foreground">
          {message}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            clearKey();
            setDraftModel(undefined);
            retry();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  const { settings, pending, feedback } = state;
  const { has_api_key: hasSavedKey } = settings;
  const model = draftModel ?? settings.model;
  const busy = pending !== undefined;

  function submit(kind: "save" | "test") {
    const candidate = password.current?.value;
    if (candidate === undefined) return;
    if (candidate.length > MAX_API_KEY_LENGTH || /[^!-~]/.test(candidate)) {
      clearFeedback();
      setKeyInvalid(true);
      return;
    }
    if (kind === "save") clearKey();
    else setKeyInvalid(false);
    run({
      kind,
      body: { model, ...(candidate === "" ? {} : { api_key: candidate }) },
    });
  }

  return (
    <div className="space-y-4" aria-busy={busy}>
      <p className="text-sm text-muted-foreground">
        Configure OpenAI for the comment agent on this installation.
      </p>
      <dl className="grid grid-cols-2 gap-3 rounded-md border p-3 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-muted-foreground">Provider</dt>
          <dd className="mt-1 font-medium">OpenAI</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Reasoning effort</dt>
          <dd className="mt-1 font-medium">Medium</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Credential</dt>
          <dd className="mt-1 font-medium">
            {hasSavedKey ? "API key saved" : "No API key saved"}
          </dd>
        </div>
      </dl>
      <div className="space-y-1.5">
        <label htmlFor={`${id}-model`} className="block text-sm font-medium">
          Model
        </label>
        <select
          id={`${id}-model`}
          className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          disabled={busy}
          value={model}
          onChange={({ currentTarget: { value } }) => {
            if (Object.hasOwn(agentProviderModels, value)) {
              setDraftModel(value as Model);
              clearFeedback();
            }
          }}
        >
          {Object.entries(agentProviderModels).map(([value, name]) => (
            <option key={value} value={value}>
              {name} · {value}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <label className="block text-sm font-medium" htmlFor={`${id}-key`}>
          OpenAI API key
        </label>
        <Input
          id={`${id}-key`}
          ref={password}
          type="password"
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={
            hasSavedKey
              ? "Enter a new key to replace the saved key"
              : "Enter an OpenAI API key"
          }
          aria-invalid={keyInvalid || undefined}
          aria-describedby={
            keyInvalid ? `${id}-key-help ${id}-key-error` : `${id}-key-help`
          }
          className="h-9 text-sm"
          onInput={({ currentTarget }) => {
            setHasCandidate(currentTarget.value !== "");
            setKeyInvalid(false);
            clearFeedback();
          }}
        />
        <p id={`${id}-key-help`} className="text-xs text-muted-foreground">
          {hasSavedKey
            ? "Leave blank to keep the saved key."
            : "Saved keys are never displayed."}{" "}
          Testing does not save changes.
        </p>
        {keyInvalid && (
          <p
            id={`${id}-key-error`}
            role="alert"
            className="text-xs text-destructive"
          >
            Enter an API key of 1–{MAX_API_KEY_LENGTH} printable ASCII
            characters with no whitespace.
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || (!hasCandidate && model === settings.model)}
          onClick={() => submit("save")}
        >
          {pending === "save" ? "Saving…" : "Save settings"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => submit("test")}
        >
          {pending === "test" ? "Testing…" : "Test connection"}
        </Button>
        {hasSavedKey && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            onClick={() => {
              clearKey();
              run({
                kind: "remove",
                body: { model: settings.model, api_key: null },
              });
            }}
          >
            {pending === "remove" ? "Removing…" : "Remove saved key"}
          </Button>
        )}
      </div>
      <p
        role={feedback?.error ? "alert" : "status"}
        className="text-xs text-muted-foreground"
      >
        {feedback?.message ??
          (pending === "test"
            ? "Testing the connection…"
            : "Connection not tested.")}
      </p>
    </div>
  );
}
