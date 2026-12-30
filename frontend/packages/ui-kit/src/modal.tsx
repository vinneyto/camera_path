"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import {
  createContext,
  useContext,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "@camera-path/ui-kit/button";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { CONTEXT_MENU_Z_INDEX } from "@camera-path/ui-kit/z-order";

const ModalCloseContext = createContext<(() => void) | undefined>(undefined);

export function useModalClose() {
  return useContext(ModalCloseContext);
}

interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  titleLeading?: ReactNode;
  contentClassName?: string;
  trigger?: ReactNode;
  returnFocusRef?: RefObject<HTMLElement | null>;
  zIndex?: number;
  children: ReactNode;
}

export function Modal({
  open,
  onOpenChange,
  title,
  titleLeading,
  contentClassName,
  trigger,
  returnFocusRef,
  zIndex = CONTEXT_MENU_Z_INDEX + 2,
  children,
}: ModalProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 bg-black/40 backdrop-blur-sm"
          style={{ zIndex: zIndex - 1 }}
        />
        <Dialog.Content
          aria-describedby={undefined}
          className={cn(
            "fixed left-1/2 top-1/2 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border bg-popover p-5 text-popover-foreground shadow-xl",
            contentClassName,
          )}
          style={{ zIndex }}
          onCloseAutoFocus={(event) => {
            if (returnFocusRef?.current) {
              event.preventDefault();
              returnFocusRef.current.focus({ preventScroll: true });
            }
          }}
        >
          <div className="mb-4 flex shrink-0 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              {titleLeading}
              <Dialog.Title className="text-sm font-semibold">
                {title}
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <Button
                aria-label="Close dialog"
                size="icon"
                variant="ghost"
                type="button"
              >
                <X className="size-4" />
              </Button>
            </Dialog.Close>
          </div>
          <ModalCloseContext.Provider value={() => onOpenChange(false)}>
            {children}
          </ModalCloseContext.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
