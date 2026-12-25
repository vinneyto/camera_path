"use client";

import { useSyncExternalStore } from "react";
import type { SceneProposalApplyRecovery } from "./editor-store";
import { useOptionalEditorStoreApi } from "./store-provider";

const empty: readonly SceneProposalApplyRecovery[] = [];
const noopSubscribe = () => () => {};

export function useSceneProposalApplyRecovery() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.getState().sceneProposalApplyRecovery ?? empty,
    () => empty,
  );
}
