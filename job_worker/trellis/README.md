# Trellis model inference

The [Camera Path CLI worker](../README.md) runs the local Apple Silicon Trellis
text/image-to-3D port as a separate process. The model process reads JSON and
writes the generated artifacts to the worker's local job directory.
Use `uv run --project cli camera-path worker init` from the repository root for
the standard setup.

## Run on a Mac

For manual model preparation on Apple Silicon, start from the repository root. Its Python 3.12
environment and Trellis checkout live under `job_worker/trellis/` and are ignored by
Git. The patch keeps exported Gaussian opacity values finite. Copy your existing
Trellis `.env` in place of the example if you have custom settings.

```bash
cd job_worker/trellis
cp .env.example .env
git clone https://github.com/vinayapathak/trellis-mac-mps.git
git -C trellis-mac-mps checkout --detach f7c175a8620c2c23923d5b6fca3bf7f53604335f
git -C trellis-mac-mps apply ../trellis-finite-opacity.patch
uv venv --python 3.12 .venv
uv sync --frozen --python 3.12
uv pip install --python .venv/bin/python -r requirements-trellis-mps.txt
```

### Download model weights

From `job_worker/trellis/`, download the text model, its shared Gaussian decoders and
the CLIP text encoder from Hugging Face.

```bash
HF_HUB_OFFLINE=0 .venv/bin/python prepare_model.py
HF_HUB_OFFLINE=0 .venv/bin/python prepare_model.py --mode image
```

The text command downloads about 2.7 GB on an empty Hugging Face cache. The image
command downloads its additional models and encoders. Both reuse cached files on
later runs, write a `pipeline.json` with local paths and print the setting for `.env`.

```dotenv
GENERATION_MODEL_DIR=~/.camera-path/models/trellis-text-base
GENERATION_IMAGE_MODEL_DIR=~/.camera-path/models/trellis-image-large
```

The image command prepares the image flow models, shared Gaussian decoders, DINOv2
encoder source/weights and U2Net background removal weights. It reuses the Hugging Face,
Torch and rembg caches. The unified worker prepares both modes with `camera-path worker init`.

Use `--model-dir` to put the config in another directory. Trellis checkpoints stay
in the Hugging Face cache; encoder/background paths point to their prepared caches. Keep `HF_HUB_OFFLINE=1` in `.env` for worker runs.
If you already have a prepared model, point `GENERATION_MODEL_DIR` to that
directory.
Remove any previous `GENERATION_TRELLIS_PORT_DIR` setting to use the checkout
beside `.env`.

## Contract tests

```bash
.venv/bin/python -m unittest discover -s tests
```

These tests cover text compatibility, image checksums, replay and conflicting job IDs.
They run in GitHub Actions without model weights or an MPS device.
