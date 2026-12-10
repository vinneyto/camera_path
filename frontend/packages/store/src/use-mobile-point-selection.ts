"use client";

import { useEditorStore } from "./store-provider";

export function useMobilePointSelection() {
  return useEditorStore((state) => state.mobilePointSelection);
}
