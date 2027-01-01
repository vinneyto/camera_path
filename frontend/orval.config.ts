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
          duplicateProject: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchForNewProject",
            },
          },
          patchProjectTimeline: {
            // Track replacement must use the revision of the edited snapshot.
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchWithReviewedRevision",
            },
          },
          createCommentSceneProposal: {
            mutator: {
              path: "packages/api/src/client/orval-fetch.ts",
              name: "orvalFetchProposalOnly",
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
