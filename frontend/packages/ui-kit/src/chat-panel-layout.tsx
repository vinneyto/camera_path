"use client";

import { LoaderCircle } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "./lib/cn";
import { DESKTOP_WORKSPACE_HEADER_HEIGHT } from "./workspace-header";

interface ChatPanelLayoutProps {
  title: string;
  subtitle?: string;
  emptyMessage: string;
  pendingMessage?: string;
  messageCount: number;
  children: ReactNode;
  composer?: ReactNode;
  headerAction?: ReactNode;
  className?: string;
}

export function ChatPanelLayout({
  title,
  subtitle,
  emptyMessage,
  pendingMessage,
  messageCount,
  children,
  composer,
  headerAction,
  className,
}: ChatPanelLayoutProps) {
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messageCount, pendingMessage]);

  return (
    <section
      aria-label={title}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col bg-background",
        className,
      )}
    >
      <div
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2.5 md:py-0",
          DESKTOP_WORKSPACE_HEADER_HEIGHT,
        )}
      >
        <div>
          <h2 className="text-xs font-semibold">{title}</h2>
          {subtitle && (
            <p className="text-[10px] text-muted-foreground">{subtitle}</p>
          )}
        </div>
        {headerAction}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {messageCount === 0 && (
          <div className="p-4 text-xs leading-5 text-muted-foreground">
            {emptyMessage}
          </div>
        )}
        {children}
        {pendingMessage && (
          <div
            role="status"
            className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground"
          >
            <LoaderCircle className="size-3.5 animate-spin" />
            {pendingMessage}
          </div>
        )}
        <div ref={endRef} />
      </div>
      {composer}
    </section>
  );
}
