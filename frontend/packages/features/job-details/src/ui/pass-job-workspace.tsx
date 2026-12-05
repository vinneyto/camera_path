"use client";

import { useEditJobThroughChat, useStartJobDraft } from "@camera-path/actions";
import { useGetJobChat } from "@camera-path/api/client/generated/client";
import type { PassJob } from "@camera-path/types/api";
import { Badge, Button } from "@camera-path/ui-kit";
import { ChatComposerForm } from "@camera-path/ui-kit/chat-composer-form";
import { ChatLine } from "@camera-path/ui-kit/chat-line";
import { ChatPanelLayout } from "@camera-path/ui-kit/chat-panel-layout";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { RefreshCw } from "lucide-react";
import Link from "next/link";
import { Fragment, useRef, useState, type FormEvent } from "react";
import { jobDraftError } from "./job-draft-error";
import { JobPassList } from "./job-pass-list";

export function PassJobWorkspace({
  job,
  canEdit,
  refreshing,
  refreshError,
  onRefresh,
}: {
  job: PassJob;
  canEdit: boolean;
  refreshing: boolean;
  refreshError: boolean;
  onRefresh: () => void;
}) {
  const [message, setMessage] = useState("");
  const requestId = useRef<string | null>(null);
  const thread = useGetJobChat(job.id, {
    query: { enabled: canEdit, retry: false },
  });
  const edit = useEditJobThroughChat();
  const start = useStartJobDraft();

  const chat = thread.data?.status === 200 ? thread.data.data : undefined;
  const turns = chat?.turns ?? [];
  const editable = canEdit && job.status === "draft";
  const canSend = editable && !!chat && !edit.isPending && !start.isPending;
  const error = jobDraftError(edit.error ?? thread.error);

  function change(value: string) {
    if (value.trim() !== message.trim()) requestId.current = null;
    setMessage(value);
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = message.trim();
    if (!content || !canSend) return;
    requestId.current ??= crypto.randomUUID();
    edit.mutate(
      { jobId: job.id, message: content, messageId: requestId.current },
      {
        onSuccess: () => {
          requestId.current = null;
          setMessage("");
        },
      },
    );
  }

  return (
    <main
      className={cn(
        "grid h-full min-h-0 min-w-0 grid-cols-1 overflow-y-auto md:grid-rows-[minmax(0,1fr)] md:overflow-hidden",
        canEdit && "md:grid-cols-[minmax(0,1fr)_300px]",
      )}
    >
      <section
        aria-label="Job plan"
        className="flex min-w-0 flex-col md:min-h-0 md:overflow-hidden"
      >
        <header className="flex shrink-0 items-center gap-3 border-b px-3 py-2.5 md:h-11 md:px-4 md:py-0">
          <Link
            className="shrink-0 text-xs text-muted-foreground hover:underline"
            href="/jobs"
          >
            ← Jobs
          </Link>
          <h1
            className="min-w-0 flex-1 truncate text-sm font-semibold"
            title={job.name ?? undefined}
          >
            {job.name ?? "Job details"}
          </h1>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label="Refresh job"
            disabled={refreshing}
            onClick={onRefresh}
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:overflow-y-auto">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Job plan</h2>
            <Badge>{job.status}</Badge>
          </div>
          {refreshError && (
            <p role="alert" className="text-xs text-destructive">
              Could not refresh this job. Try again.
            </p>
          )}
          {job.error &&
            !Object.values(job.execution.passes).some(
              (pass) => pass.error?.message === job.error?.message,
            ) && (
              <p role="alert" className="text-xs text-destructive">
                {job.error.message}
              </p>
            )}
          <div className="md:my-auto">
            <JobPassList job={job} />
          </div>
          {start.error && (
            <p role="alert" className="text-xs text-destructive">
              {jobDraftError(start.error)}
            </p>
          )}
          {editable && (
            <div className="mt-auto flex items-center justify-end gap-2 md:mt-0">
              <Button
                disabled={
                  !job.definition.passes.length ||
                  edit.isPending ||
                  start.isPending
                }
                onClick={() => start.mutate(job.id)}
              >
                {start.isPending ? "Starting…" : "Start job"}
              </Button>
            </div>
          )}
        </div>
      </section>

      {canEdit && (
        <ChatPanelLayout
          title="Job agent"
          emptyMessage={
            editable
              ? "Describe the passes you want to run."
              : "No conversation yet."
          }
          pendingMessage={
            edit.isPending ? "Agent is editing the draft…" : undefined
          }
          messageCount={turns.length}
          className="h-[min(620px,70dvh)] min-h-[300px] overflow-hidden border-t md:h-full md:min-h-0 md:border-l md:border-t-0"
          composer={
            <ChatComposerForm
              label="Message to job agent"
              placeholder="Generate an image of a chair, then turn it into 3DGS…"
              message={message}
              disabled={!canSend}
              onChange={change}
              onSubmit={send}
              content={
                error && (
                  <p role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                )
              }
            />
          }
        >
          {turns.map((turn) => (
            <Fragment key={turn.id}>
              <ChatLine role="user">
                <p className="whitespace-pre-wrap break-words">
                  {turn.message}
                </p>
              </ChatLine>
              <ChatLine role="assistant">
                <p className="whitespace-pre-wrap break-words">{turn.answer}</p>
              </ChatLine>
            </Fragment>
          ))}
        </ChatPanelLayout>
      )}
    </main>
  );
}
