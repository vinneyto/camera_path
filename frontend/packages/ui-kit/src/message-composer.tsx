"use client";

import { Send } from "lucide-react";
import type { FormEvent, ReactNode, Ref } from "react";
import { AutoGrowingTextarea } from "./auto-growing-textarea";
import { Button } from "./button";
import { cn } from "./lib/cn";

export interface MessageComposerAction {
  id: string;
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  preserveFocus?: boolean;
}

interface MessageComposerProps {
  message: string;
  disabled: boolean;
  sendDisabled?: boolean;
  label: string;
  placeholder: string;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  content?: ReactNode;
  inlineActions?: ReactNode;
  beforeSendAction?: ReactNode;
  splitControls?: boolean;
  actions?: readonly MessageComposerAction[];
  inputRef?: Ref<HTMLTextAreaElement>;
  maxLength?: number;
  sendLabel?: string;
  submitOnEnter?: boolean;
  className?: string;
}

export function MessageComposer({
  message,
  disabled,
  sendDisabled,
  label,
  placeholder,
  onChange,
  onSubmit,
  content,
  inlineActions,
  beforeSendAction,
  splitControls = false,
  actions,
  inputRef,
  maxLength,
  sendLabel = "Send message",
  submitOnEnter = false,
  className,
}: MessageComposerProps) {
  const canSend = !disabled && !sendDisabled && Boolean(message.trim());

  return (
    <form
      className={cn(
        "shrink-0 space-y-2 border-t p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]",
        className,
      )}
      onSubmit={onSubmit}
    >
      {content}
      <div className="rounded-xl border border-input bg-transparent shadow-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring focus-within:outline-hidden">
        <AutoGrowingTextarea
          ref={inputRef}
          aria-label={label}
          className="text-base md:text-xs min-h-10 rounded-none border-0 px-2.5 pb-1 pt-2.5 shadow-none focus:ring-0 focus:ring-offset-0 focus:outline-none"
          disabled={disabled}
          maxLength={maxLength}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              submitOnEnter &&
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (canSend) event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={placeholder}
          value={message}
        />
        <div className="flex items-center justify-end gap-1.5 px-1.5 pb-1.5">
          {splitControls && inlineActions ? (
            <div className="mr-auto flex shrink-0 items-center gap-1.5">
              {inlineActions}
            </div>
          ) : (
            inlineActions
          )}
          {actions?.map((action) => (
            <Button
              key={action.id}
              aria-label={action.label}
              disabled={disabled || action.disabled}
              onPointerDown={
                action.preserveFocus
                  ? (event) => event.preventDefault()
                  : undefined
              }
              onClick={action.onClick}
              size="icon"
              type="button"
              variant="ghost"
            >
              <span aria-hidden="true">{action.icon}</span>
            </Button>
          ))}
          {beforeSendAction}
          <Button
            aria-label={sendLabel}
            className={
              splitControls
                ? "shrink-0 rounded-full hover:bg-foreground [.dark_&]:bg-white [.dark_&]:hover:bg-primary"
                : undefined
            }
            disabled={!canSend}
            size="icon"
            type="submit"
          >
            <Send aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      </div>
      {submitOnEnter && (
        <p className="text-[9px] text-muted-foreground">
          Enter to send · Shift+Enter for a new line
        </p>
      )}
    </form>
  );
}
