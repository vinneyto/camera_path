import { CheckCircle2, Circle, CircleAlert, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import type { PassStateStatus } from "@camera-path/types/api";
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
  PassStateStatus,
  { icon: typeof Circle; text: string; border: string }
>;

export function PassCard({
  label,
  status = "pending",
  statusLabel = status,
  error,
  details,
  size = "default",
  children,
}: {
  label: string;
  status?: PassStateStatus;
  statusLabel?: string;
  error?: string;
  details: unknown;
  size?: "default" | "compact";
  children?: ReactNode;
}) {
  const style = STATUS_STYLE[status];
  const Icon = style.icon;
  return (
    <li
      className={cn(
        "min-w-0 border-x border-b first:rounded-t-md first:border-t last:rounded-b-md",
        size === "compact" ? "p-2" : "p-3",
        style.border,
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
