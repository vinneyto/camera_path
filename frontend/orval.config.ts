import { defineConfig } from "orval";

export default defineConfig({
  cameraPath: {
    input: "../backend/openapi.json",
    output: {
      clean: true,
      target: "packages/api/src/client/generated/client.ts",
      schemas: "packages/types/src/api",
      client: "react-query",
      httpClient: "fetch",
      mode: "single",
      override: {
        mutator: {
          path: "packages/api/src/client/orval-fetch.ts",
          name: "orvalFetch",
        },
        operations: {
          updateAgentProviderSettings: {
            // Write-only credentials must never enter TanStack's mutation cache.
            query: { useMutation: false },
          },
          testAgentProviderConnection: {
            query: { useMutation: false },
          },
          applyCommentProposalVersion: {
            // The exact version's review token replaces cached project If-Match.
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          applyCommentSceneDiff: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          replaceCommentSceneDiff: {
            // Draft replacement is guarded by its proposal revision in the body.
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          convertSceneMarker: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          setCommentThreadWorkflow: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          updateCommentThreadMessage: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          deleteCommentThreadMessage: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          attachCommentAnnotation: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          removeCommentAnnotation: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
        },
      },
    },
  },
});
