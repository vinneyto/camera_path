"use client";
import { useSyncExternalStore } from "react";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function useHasPendingSceneProposal(pinId: string | undefined) {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () =>
      pinId !== undefined &&
      (store?.getState().pendingSceneProposalPins.has(pinId) ?? false),
    () => false,
  );
}
