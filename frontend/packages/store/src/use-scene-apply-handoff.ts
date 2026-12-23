"use client";

import { useSyncExternalStore } from "react";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function useSceneApplyHandoff() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.getState().sceneApplyHandoff ?? null,
    () => null,
  );
}
