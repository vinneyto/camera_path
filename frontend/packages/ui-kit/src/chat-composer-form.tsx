"use client";

import { Send } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { AutoGrowingTextarea } from "./auto-growing-textarea";
import { Button } from "./button";

interface ChatComposerFormProps {
  message: string;
  disabled: boolean;
  label: string;
  placeholder: string;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  content?: ReactNode;
  actions?: ReactNode;
}

export function ChatComposerForm({
  message,
  disabled,
  label,
  placeholder,
  onChange,
  onSubmit,
  content,
  actions,
}: ChatComposerFormProps) {
  return (
    <form
      className="shrink-0 space-y-2 border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      onSubmit={onSubmit}
    >
      {content}
      <div className="rounded-xl border border-input bg-transparent shadow-xs focus-within:ring-2 focus-within:ring-ring">
        <AutoGrowingTextarea
          aria-label={label}
          className="text-base md:text-xs min-h-10 rounded-none border-0 px-2.5 pb-1 pt-2.5 shadow-none focus-visible:ring-0"
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={placeholder}
          value={message}
        />
        <div className="flex items-center justify-end gap-1.5 px-1.5 pb-1.5">
          {actions}
          <Button
            aria-label="Send message"
            disabled={disabled || !message.trim()}
            size="icon"
            type="submit"
          >
            <Send className="size-3.5" />
          </Button>
        </div>
      </div>
      <p className="text-[9px] text-muted-foreground">
        Enter to send · Shift+Enter for a new line
      </p>
    </form>
  );
}
