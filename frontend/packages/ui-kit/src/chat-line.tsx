"use client";

import { Bot, UserRound } from "lucide-react";
import type { ReactNode } from "react";

export function ChatLine({
  role,
  children,
}: {
  role: "user" | "assistant";
  children: ReactNode;
}) {
  const Icon = role === "assistant" ? Bot : UserRound;
  return (
    <div
      className={`flex gap-2 px-3 py-2.5 ${role === "user" ? "bg-muted/40" : ""}`}
    >
      <div className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border bg-background">
        <Icon className="size-3" />
      </div>
      <div className="min-w-0 flex-1 text-xs leading-5 text-foreground/90">
        {children}
      </div>
    </div>
  );
}
