# Local pass worker

The Camera Path CLI uses one device session for legacy commands and pass jobs.
On Apple Silicon, the pass catalog uses ComfyUI for image generation and editing,
and Trellis for 3D Gaussian splats. The worker publishes generated artifacts through
the Camera Path API when it completes a pass.

## Prepare the runners

Install Git and `uv`, then request access to download FLUX on Hugging Face.
[FLUX 3 Image Klein model pack](https://huggingface.co/black-forest-labs/flux-3-image-klein-comfy)

Run these commands from the repository root.

```sh
uvx --from huggingface-hub hf auth login
uv run --project cli camera-path worker init
uv run --project cli camera-path --profile dev login
uv run --project cli camera-path --profile dev worker
```

Run `init` again to resume incomplete downloads or reuse the prepared files.
Tools, Python 3.12 environments, Hugging Face snapshots and prepared Trellis
configs live in the ignored `.worker-cache/` directory by default.
To reuse another checkout's cache, copy `job_worker/.env.example` to
`job_worker/.env` and set `CAMERA_PATH_WORKER_CACHE` to that cache's absolute
path. Set `HF_HUB_CACHE` if the Hugging Face snapshots live outside the
worker cache's `hub/` directory. Worker setup and startup both read this file,
including when launched through **Dev Setup** and **Dev Local Inference**.
Environment variables take precedence. Trellis reuses the Torch and rembg
caches for DINOv2 and U2Net.

ComfyUI is pinned to v0.41.3. The two API workflows in
`src/camera_path_job_worker/workflows/` use the same distilled BF16 FLUX
transformer, Qwen3-VL text encoder, Qwen3.5 prompt upsampler and FLUX VAE.
The API graphs adapt the official BF16 text-to-image and single-reference
editing workflows from the pinned model pack. They use 16 Euler steps with
the simple schedule. Editing keeps the input aspect ratio at about 1 MP.
The ComfyUI patch places text encoding and upsampling on MPS while retaining
CPU offloading.
Budget about 39 GB for the FLUX checkpoints plus space for the two environments
and Trellis. The Trellis preparation pins the two model revisions, the CLIP
checkpoint, the DINOv2 source and the Trellis MPS port. It applies the existing
finite-opacity patch before running the port.

For older single-operation Painter jobs, run
`uv run --project cli camera-path download-weights` to prepare
[Painter](painter/README.md). Its Python environment lives in `job_worker/painter/.venv`.
If you have a custom Painter `.env`, copy it from the old source directory before setup.
The worker advertises the available legacy capabilities alongside
`pass_jobs: true` once both managed pass runners are ready.

## Worker API key

An editor can create a **Worker** key under **Profile & settings → API keys**.
Copy it when issued and set `CAMERA_PATH_WORKER_API_KEY` in
`job_worker/.env` or the process environment. Start the same
`camera-path --profile dev worker` or `camera-path --profile prod worker`
command. The key authenticates both WebSocket notifications and REST calls.
With the key unset, the worker uses its browser-issued session from Keychain.
API keys expire after 30 days. Replace the configured key before expiry and
revoke the old key from the same profile panel.

## Execution

The worker takes a single job at a time and renews its lease while a pass runs.
It resumes from the backend's saved pass states and fetches library results
using their recorded asset bindings. A pass-scoped local journal retains staged
artifact metadata across retries. ComfyUI listens only on loopback and exits
after each workflow stage. The prompt upsampler exits before the diffusion
checkpoint loads, and the renderer exits before a Trellis pass starts.
An ordered job can include several `generate_3dgs` and `replace_anchor_with_asset`
passes. Each replacement can reference an earlier model output. The worker invokes
the backend's claim-scoped replacement endpoint, which records the scene output
alongside the pass status.
