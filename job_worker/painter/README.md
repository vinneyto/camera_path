# Painter image inference

Painter generates and edits transparent PNGs using FLUX.2 klein **4B** (Apache-2.0)
and U²-Net background removal. The [Camera Path CLI worker](../README.md) runs
Painter for older single-operation image jobs.

## Model setup

On Apple Silicon, run `uv run --project cli camera-path download-weights` from
the repository root, then start **Dev Local Inference**. The first setup needs
about 16 GB for FLUX weights, plus the Python environment and U²-Net.
For custom settings, copy `.env.example` to `job_worker/painter/.env` before
preparing the environment. Existing environment variables take precedence.

```dotenv
PAINTER_MODEL_DIR=~/.camera-path/models/flux2-klein-4b
PAINTER_DEVICE=mps
PAINTER_UNLOAD_AFTER_JOB=1
HF_HUB_OFFLINE=1
```

The preparation command writes `painter.json` under `PAINTER_MODEL_DIR`.
Keep the Hugging Face and rembg caches for offline inference.
`PAINTER_UNLOAD_AFTER_JOB=1` releases the pipeline and MPS cache between jobs
so Trellis can use the same Mac. Transparent editing inputs are composited on
white before FLUX, then background removal produces a transparent PNG.

## Tests

The normal tests need no model weights or ML dependencies:

```sh
uv sync --frozen --project job_worker/painter
job_worker/painter/.venv/bin/python -m unittest discover -s job_worker/painter/tests -v
```

Backend tests cover provider snapshots, PNG import, input deletion locks,
OpenAI recovery without automatic re-billing, hidden chat versions and job APIs.
