"use client";
import type { Ref } from "react";
import { CHAT_IMAGE_ACCEPT } from "../constants";

export function ChatImageInput({
  ref,
  disabled,
  onAdd,
}: {
  ref: Ref<HTMLInputElement>;
  disabled: boolean;
  onAdd: (files: File[]) => void;
}) {
  return (
    <input
      ref={ref}
      aria-label="Attach images"
      hidden
      type="file"
      accept={CHAT_IMAGE_ACCEPT}
      multiple
      disabled={disabled}
      onChange={(event) => {
        onAdd(Array.from(event.target.files ?? []));
        event.target.value = "";
      }}
    />
  );
}
