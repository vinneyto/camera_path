"use client";
import {
  getListLibraryAssetsQueryKey,
  useListLibraryAssets,
} from "../client/generated/client";
import { useAuth } from "../identity/auth-provider";
export function useLibraryCatalog() {
  const { canEdit, username } = useAuth();
  const audience = canEdit ? ["editor", username] : ["public"];
  const query = useListLibraryAssets({
    query: {
      queryKey: [...getListLibraryAssetsQueryKey(), audience],
      meta: { privateLibrary: canEdit },
    },
    request: { credentials: canEdit ? "same-origin" : "omit" },
  });
  return {
    ...query,
    data: query.data?.status === 200 ? query.data : undefined,
    error:
      query.error instanceof Error
        ? query.error
        : query.error
          ? new Error(String(query.error))
          : null,
  };
}
