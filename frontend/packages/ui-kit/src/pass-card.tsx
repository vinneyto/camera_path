import { CheckCircle2, Circle, CircleAlert, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import type { PipelineStepRunStatus } from "@camera-path/types/api";
import { cn } from "./lib/cn";

const STATUS_STYLE = {
  pending: {
    icon: Circle,
    text: "text-muted-foreground",
    border: "border-border",
  },
  running: {
    icon: LoaderCircle,
    text: "animate-spin text-muted-foreground",
    border: "border-border",
  },
  waiting: {
    icon: LoaderCircle,
    text: "animate-spin text-muted-foreground",
    border: "border-border",
  },
  succeeded: {
    icon: CheckCircle2,
    text: "text-emerald-500",
    border: "border-emerald-500/70",
  },
  failed: {
    icon: CircleAlert,
    text: "text-destructive",
    border: "border-destructive/70",
  },
} satisfies Record<
  PipelineStepRunStatus,
  { icon: typeof Circle; text: string; border: string }
>;

export function PassCard({
  label,
  status = "pending",
  statusLabel = status,
  error,
  details,
  bordered,
  children,
}: {
  label: string;
  status?: PipelineStepRunStatus;
  statusLabel?: string;
  error?: string;
  details: unknown;
  bordered?: boolean;
  children?: ReactNode;
}) {
  const style = STATUS_STYLE[status];
  const Icon = style.icon;
  return (
    <li
      className={cn(
        "min-w-0 py-1",
        bordered && "rounded-md border p-3",
        bordered && style.border,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon
          aria-hidden
          className={cn("mt-0.5 size-3.5 shrink-0", style.text)}
        />
        <div className="min-w-0 flex-1">
          <p className="break-words text-[11px]">{label}</p>
          <p className="text-[10px] text-muted-foreground">{statusLabel}</p>
          {error && (
            <p
              role="alert"
              className="break-words text-[11px] text-destructive"
            >
              {error}
            </p>
          )}
          {children}
        </div>
      </div>
      <details className="ml-5 mt-1 text-[10px] text-muted-foreground">
        <summary className="cursor-pointer">Parameters and result</summary>
        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/30 p-2">
          {JSON.stringify(details, null, 2)}
        </pre>
      </details>
    </li>
  );
}
