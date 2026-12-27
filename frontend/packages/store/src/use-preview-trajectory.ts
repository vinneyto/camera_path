"use client";
import { useSyncExternalStore } from "react";
import { readPreviewTrajectory } from "./read-preview-trajectory";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function usePreviewTrajectory() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store && readPreviewTrajectory(store.getState()),
    () => undefined,
  );
}
