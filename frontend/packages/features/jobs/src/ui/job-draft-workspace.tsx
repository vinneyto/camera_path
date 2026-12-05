"use client";

import { useEditJobThroughChat, useStartJobDraft } from "@camera-path/actions";
import { useGetJobChat } from "@camera-path/api/client/generated/client";
import { JOBS_POLL_INTERVAL_MS } from "@camera-path/api/constants";
import { Badge, Button } from "@camera-path/ui-kit";
import { ChatComposerForm } from "@camera-path/ui-kit/chat-composer-form";
import { ChatLine } from "@camera-path/ui-kit/chat-line";
import { ChatPanelLayout } from "@camera-path/ui-kit/chat-panel-layout";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Fragment,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { jobDraftError } from "./job-draft-error";
import { JobPassList } from "./job-pass-list";

export function JobDraftWorkspace({ header }: { header: ReactNode }) {
  const params = useSearchParams();
  const jobId = params.get("jobId");
  const [message, setMessage] = useState("");
  const requestId = useRef<string | null>(null);
  const thread = useGetJobChat(jobId ?? "", {
    query: {
      enabled: jobId !== null,
      retry: false,
      refetchInterval: ({ state: { data } }) => {
        const status = data?.status === 200 ? data.data.job.status : undefined;
        return status === "queued" ||
          status === "running" ||
          status === "stopping"
          ? JOBS_POLL_INTERVAL_MS
          : false;
      },
    },
  });
  const edit = useEditJobThroughChat((id) => {
    const url = new URL(window.location.href);
    url.searchParams.set("jobId", id);
    window.history.replaceState(null, "", url);
  });
  const start = useStartJobDraft();

  const chat = thread.data?.status === 200 ? thread.data.data : undefined;
  const job = chat?.job;
  const turns = chat?.turns ?? [];
  const locked = job !== undefined && job.status !== "draft";
  const error = jobDraftError(edit.error ?? thread.error);

  function change(value: string) {
    if (value.trim() !== message.trim()) requestId.current = null;
    setMessage(value);
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = message.trim();
    if (!content || locked || edit.isPending || start.isPending) return;
    requestId.current ??= crypto.randomUUID();
    edit.mutate(
      { jobId, message: content, messageId: requestId.current },
      {
        onSuccess: () => {
          requestId.current = null;
          setMessage("");
        },
      },
    );
  }

  return (
    <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(0,1fr)_300px] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
      <section
        aria-label="Job plan"
        className="flex min-w-0 flex-col md:min-h-0 md:overflow-hidden"
      >
        {header}
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:overflow-y-auto">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Job plan</h2>
            {job && <Badge>{job.status}</Badge>}
          </div>
          <div className="md:my-auto">
            <JobPassList job={job} />
          </div>
          {start.error && (
            <p role="alert" className="text-xs text-destructive">
              {jobDraftError(start.error)}
            </p>
          )}
          <div className="mt-auto flex items-center justify-end gap-2 md:mt-0">
            {locked && (
              <Link className="text-sm underline" href={`/jobs/${job.id}`}>
                View job
              </Link>
            )}
            {!locked && (
              <Button
                disabled={
                  !job?.definition.passes.length ||
                  edit.isPending ||
                  start.isPending
                }
                onClick={() => {
                  if (job) start.mutate(job.id);
                }}
              >
                {start.isPending ? "Starting…" : "Start job"}
              </Button>
            )}
          </div>
        </div>
      </section>

      <ChatPanelLayout
        title="Job agent"
        emptyMessage="Describe the passes you want to run."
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
            disabled={
              locked ||
              edit.isPending ||
              start.isPending ||
              (jobId !== null && !job)
            }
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
              <p className="whitespace-pre-wrap break-words">{turn.message}</p>
            </ChatLine>
            <ChatLine role="assistant">
              <p className="whitespace-pre-wrap break-words">{turn.answer}</p>
            </ChatLine>
          </Fragment>
        ))}
      </ChatPanelLayout>
    </div>
  );
}
