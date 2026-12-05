"use client";
import { PassCard } from "@camera-path/ui-kit/pass-card";
import type {
  ChatAttachment,
  PipelineStep as Step,
  PipelineStepRun,
} from "@camera-path/types/api";
import { ChatImage } from "./chat-image";
import { PIPELINE_PHASE_LABELS } from "../constants";
import Link from "next/link";

export function PipelineStep({
  step,
  run,
  onContinue,
  disabled,
}: {
  step: Step;
  run?: PipelineStepRun;
  onContinue?: (image: ChatAttachment, anchorId?: string | null) => void;
  disabled?: boolean;
}) {
  const image = run?.output?.image as ChatAttachment | undefined;
  const anchorId = run?.output?.anchor_id as string | null | undefined;
  return (
    <PassCard
      label={step.command.replaceAll("_", " ")}
      status={run?.status}
      statusLabel={run?.phase ? PIPELINE_PHASE_LABELS[run.phase] : undefined}
      error={run?.error?.message}
      details={{
        input: run?.input ?? step.input,
        output: run?.output ?? null,
        job_id: run?.job_id ?? null,
      }}
    >
      {run?.job_id && (
        <Link
          href={`/jobs/${run.job_id}`}
          className="text-[10px] text-muted-foreground hover:underline"
        >
          View job
        </Link>
      )}
      {image && (
        <ChatImage
          image={image}
          disabled={disabled}
          onContinue={
            onContinue ? () => onContinue(image, anchorId) : undefined
          }
        />
      )}
    </PassCard>
  );
}
