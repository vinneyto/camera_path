"use client";
import { Plus } from "lucide-react";
import { type FormEvent, useState } from "react";

import { Button } from "./button";
import { Input } from "./input";

interface NamedCreateFormProps {
  label: string;
  placeholder: string;
  submitLabel?: string;
  maxLength?: number;
  disabled?: boolean;
  onCreate: (name: string) => Promise<boolean>;
}

export function NamedCreateForm({
  label,
  placeholder,
  submitLabel = "Create",
  maxLength,
  disabled,
  onCreate,
}: NamedCreateFormProps) {
  const [name, setName] = useState("");

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmedName = name.trim();
    if (disabled || !trimmedName) return;
    if (await onCreate(trimmedName)) setName("");
  }

  return (
    <form className="flex gap-2" onSubmit={handleSubmit}>
      <Input
        className="min-w-0 flex-1"
        aria-label={label}
        placeholder={placeholder}
        maxLength={maxLength}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Button
        className="shrink-0 whitespace-nowrap"
        disabled={disabled || !name.trim()}
        type="submit"
      >
        <Plus className="size-3.5" aria-hidden />
        {submitLabel}
      </Button>
    </form>
  );
}
