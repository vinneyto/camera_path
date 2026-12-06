"""Prepare the isolated model environments for the Apple Silicon worker."""

import fcntl
import os
import platform
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

COMFY_REVISION = "8713616fcc321624e306bbd36be5906203dcb0dc"  # v0.41.3
TRELLIS_REVISION = "f7c175a8620c2c23923d5b6fca3bf7f53604335f"
FLUX_REPO = "black-forest-labs/flux-3-image-klein-comfy"
FLUX_REVISION = "09192d1abae1e57e1a2fcbc5b701cd1d9e2abd51"
FLUX_FILES = {
    "diffusion_models/flux3-image-klein-bf16.safetensors": 11_097_404_512,
    "text_encoders/qwen3vl_4b_bf16.safetensors": 8_875_719_408,
    "text_encoders/qwen3.5_9b_flux3_prompt_upsampler_bf16.safetensors": 18_819_722_392,
    "vae/flux2-vae.safetensors": 336_211_292,
}


def flux_snapshot(hub):
    return (
        Path(hub).expanduser()
        / ("models--" + FLUX_REPO.replace("/", "--"))
        / "snapshots"
        / FLUX_REVISION
    )


def missing_flux_files(snapshot):
    return [
        name
        for name, size in FLUX_FILES.items()
        if not (snapshot / name).is_file() or (snapshot / name).stat().st_size != size
    ]


def cache_dir(root):
    return (
        Path(os.getenv("CAMERA_PATH_WORKER_CACHE") or root / ".worker-cache")
        .expanduser()
        .resolve()
    )


def python_for(directory):
    return directory / "bin/python"


def environment():
    return {
        key: value
        for key, value in os.environ.items()
        if key not in {"UV_PROJECT_ENVIRONMENT", "VIRTUAL_ENV"}
    }


def checked(*command, cwd, env=None):
    try:
        subprocess.run(command, cwd=cwd, env=env, check=True)
    except (OSError, subprocess.CalledProcessError):
        raise RuntimeError(
            f"Setup failed for {cwd.name}. See the command output above."
        ) from None


def ensure_checkout(cache, name, repo, revision, *, patch=None):
    final = cache / name
    if not final.exists():
        with TemporaryDirectory(dir=cache) as tmp:
            checkout = Path(tmp) / "checkout"
            checked("git", "init", "-q", checkout, cwd=cache)
            checked("git", "fetch", "--depth=1", repo, revision, cwd=checkout)
            checked("git", "checkout", "--detach", "FETCH_HEAD", cwd=checkout)
            if patch is not None:
                checked("git", "apply", patch, cwd=checkout)
            checkout.rename(final)
    actual = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=final, text=True
    ).strip()
    if actual != revision:
        raise ValueError(f"{final} is at {actual}. Expected {revision}.")
    if (
        patch is not None
        and subprocess.run(
            ["git", "apply", "--reverse", "--check", patch],
            cwd=final,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        ).returncode
    ):
        checked("git", "apply", patch, cwd=final)
    return final


def ensure_venv(path, cache, env):
    if not python_for(path).is_file():
        checked("uv", "venv", "--python", "3.12", path, cwd=cache, env=env)


def setup_trellis(root, cache, env):
    source = root / "job_worker/trellis"
    ensure_checkout(
        cache,
        f"trellis-{TRELLIS_REVISION[:7]}",
        "https://github.com/vinayapathak/trellis-mac-mps.git",
        TRELLIS_REVISION,
        patch=source / "trellis-finite-opacity.patch",
    )
    venv = cache / "trellis-env"
    ensure_venv(venv, cache, env)
    executable = python_for(venv)
    checked(
        "uv",
        "pip",
        "install",
        "--python",
        executable,
        "-e",
        source,
        "-r",
        source / "requirements-trellis-mps.txt",
        cwd=cache,
        env=env,
    )
    for mode, model in (
        ("text", "trellis-text-base"),
        ("image", "trellis-image-large"),
    ):
        checked(
            executable,
            source / "prepare_model.py",
            "--mode",
            mode,
            "--model-dir",
            cache / "trellis-models" / model,
            cwd=source,
            env=env,
        )


def setup_comfy(root, cache, env):
    ensure_checkout(
        cache,
        f"comfy-{COMFY_REVISION[:7]}",
        "https://github.com/Comfy-Org/ComfyUI.git",
        COMFY_REVISION,
        patch=root / "job_worker/comfy/mps-text-encoder.patch",
    )
    venv = cache / "comfy-env"
    ensure_venv(venv, cache, env)
    executable = python_for(venv)
    checked(
        "uv",
        "pip",
        "sync",
        "--python",
        executable,
        root / "job_worker/comfy/requirements-mps.txt",
        cwd=cache,
        env=env,
    )
    missing = missing_flux_files(flux_snapshot(env["HF_HUB_CACHE"]))
    if not missing:
        print("Reusing the pinned FLUX 3 Image Klein BF16 weights.", flush=True)
        return

    print(
        f"Preparing FLUX 3 Image Klein (distilled BF16, {FLUX_REVISION}).", flush=True
    )
    try:
        subprocess.run(
            [
                venv / "bin/hf",
                "download",
                FLUX_REPO,
                *missing,
                "--revision",
                FLUX_REVISION,
            ],
            cwd=cache,
            env=env,
            check=True,
        )
    except subprocess.CalledProcessError:
        raise RuntimeError(
            f"FLUX preparation failed. For HTTP 401/403, request access at "
            f"https://huggingface.co/{FLUX_REPO} and sign in with "
            "'uvx --from huggingface-hub hf auth login'."
        ) from None


def initialize(root, *, legacy_only=False):
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        raise ValueError("Preparing the local models requires an Apple Silicon Mac.")
    if shutil.which("uv") is None:
        raise ValueError("Install uv before preparing the local models.")
    cache = cache_dir(root)
    cache.mkdir(parents=True, exist_ok=True)
    env = environment()
    env.setdefault("HF_HUB_CACHE", str(cache / "hub"))
    env["HF_HUB_OFFLINE"] = "0"
    env["TRANSFORMERS_OFFLINE"] = "0"
    with (cache / "init.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError(
                f"Another worker initialization is using {cache}."
            ) from None
        setup_trellis(root, cache, env)
        if legacy_only:
            painter = root / "job_worker/painter"
            checked(
                "uv",
                "sync",
                "--frozen",
                "--extra",
                "inference",
                "--python",
                "3.12",
                cwd=painter,
                env=env,
            )
            checked(
                painter / ".venv/bin/python",
                "scripts/prepare_model.py",
                cwd=painter,
                env=environment() | {"HF_HUB_OFFLINE": "0"},
            )
        else:
            setup_comfy(root, cache, env)
    print(f"Prepared worker tools and models in {cache}.", flush=True)
