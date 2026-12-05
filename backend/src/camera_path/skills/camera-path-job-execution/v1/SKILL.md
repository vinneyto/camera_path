---
name: camera-path-job-execution
description: Execute Camera Path job passes and bind published results to their named outputs.
---

# Execute a Camera Path job

1. Read `/api/v1/openapi.json` on the Camera Path API origin. Use the Jobs and Library operations and the schema for each planned pass type.
2. Read the started job with `GET /api/v1/jobs/{job_id}`. Process its passes in definition order. Skip completed passes and start work only while the job is queued or running.
3. Resolve each `$ref` after its producer succeeds. The reference joins a pass ID and a named output declared in the producer's `x-pass-outputs`. For library results, read `execution.asset_bindings[pass_id][output_name]`. Unwrap the single entry for a single-asset output. Other results are under `execution.passes[pass_id].outputs`.
4. Mark the pass running with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/start`. Perform its declared operation.
5. Publish any artifact through the Library API. Keep the ready asset ID and, when applicable, the specific file ID.
6. Complete the pass with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/complete`. Use the output names from OpenAPI and send an array of asset references for each library output.
7. On a retry of completion after publication, submit the same output references. If the operation fails, report its error with `POST /api/v1/jobs/{job_id}/passes/{pass_id}/fail`.

## Publish an image and use it for 3DGS

Once you have published the image for the `publish_reference` pass, submit this completion body.

```json
{
  "outputs": {
    "image": [
      {
        "asset_id": "a0dc0846-b5a8-4933-9305-fa1514fdb9a7"
      }
    ]
  }
}
```

A later `generate_3dgs` pass can consume that image as `{"$ref":"publish_reference.image"}`.
