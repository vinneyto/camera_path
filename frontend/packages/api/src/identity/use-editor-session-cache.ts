"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { editorSessionQueryKey } from "./editor-session-query-key";
import { readEditorSession } from "./read-editor-session";

export function useEditorSessionCache() {
  const client = useQueryClient();
  // Keep the subscription boundary stable across renders for this exact client.
  return useMemo(
    () => ({
      read: () => readEditorSession(client),
      subscribe: (onChange: () => void) =>
        client.getQueryCache().subscribe(({ query }) => {
          if (query.queryKey[0] === editorSessionQueryKey[0]) onChange();
        }),
    }),
    [client],
  );
}
