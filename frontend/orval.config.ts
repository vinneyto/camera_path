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
          publishCommentSceneCommit: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          restoreCommentSceneCommit: {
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
