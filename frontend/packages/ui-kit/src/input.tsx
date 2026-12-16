import * as React from "react";

import { cn } from "@camera-path/ui-kit/lib/cn";

export function Input({
  className,
  type,
  ...props
}: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "flex h-8 w-full rounded-md border border-input bg-transparent px-2.5 py-1 text-xs shadow-xs outline-none placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring focus:outline-hidden disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
