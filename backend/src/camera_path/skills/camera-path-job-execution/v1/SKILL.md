---
name: camera-path-job-execution
description: Execute Camera Path job passes and bind published results to their named outputs.
---

# Execute a Camera Path job

1. Read `/api/v1/openapi.json` on the Camera Path API origin. Use the Jobs and Library operations. Job passes are `generate_image`, `edit_image`, and `generate_3dgs`.
2. Read the started job with `GET /api/v1/jobs/{job_id}`. Process its passes in definition order. Skip completed passes and start work only while the job is queued or running.
3. Resolve each `$ref` after its producer succeeds. The reference joins a pass ID and a named output declared in the producer's `x-pass-outputs`. Read `execution.asset_bindings[pass_id][output_name]`. Unwrap the single entry for a single-asset output.
4. Mark the pass running with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/start`. Perform its declared operation.
5. Publish any artifact through the Library API. Keep the ready asset ID and, when applicable, the specific file ID.
6. Complete the pass with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/complete`. Use the output names from OpenAPI and send an array of asset references for each library output.
7. On a retry of completion after publication, submit the same output references. If the operation fails, report its error with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/fail`.

## Use an existing image for 3DGS

Upload the image through the Library API. Pass its ready asset ID directly in the job definition.

```json
{
  "schema_version": 1,
  "passes": [
    {
      "id": "model",
      "type": "generate_3dgs",
      "input": {
        "image": { "asset_id": "a0dc0846-b5a8-4933-9305-fa1514fdb9a7" }
      }
    }
  ]
}
```

For an image generated within the job, use a reference such as `{"$ref":"reference.image"}`.

## Place a generated model

Read the ready model asset ID from the completed pass. Read the project's ETag and call
`POST /api/v1/projects/{project_id}/anchors/{anchor_id}/replace-with-asset` with
`If-Match` and a body containing `library_asset_id`. The response identifies the
scene object and returns the new project ETag.
