"use client";
import { useAssetId } from "@camera-path/store";
import {
  getGetLibraryAssetQueryKey,
  useGetLibraryAsset,
} from "../client/generated/client";
import { useAuth } from "../identity/auth-provider";
export function useLibraryAssetResource(id?: string) {
  const { canEdit, username } = useAuth();
  const assetId = useAssetId(id);
  const audience = canEdit ? ["editor", username] : ["public"];
  const query = useGetLibraryAsset(assetId, {
    query: {
      queryKey: [...getGetLibraryAssetQueryKey(assetId), audience],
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
