import * as React from "react";

import { cn } from "@camera-path/ui-kit/lib/cn";

export function Textarea({
  className,
  ...props
}: React.ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn(
        "flex min-h-20 w-full resize-none rounded-md border border-input bg-transparent px-2.5 py-2 text-xs shadow-xs outline-none placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring focus:outline-hidden disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}
