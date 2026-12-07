"""Supervise ComfyUI processes for captioning and rendering."""

import asyncio
import json
import os
import secrets
import shutil
import socket
from contextlib import asynccontextmanager
from importlib.resources import files
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from PIL import Image, ImageOps

from .setup_models import (
    COMFY_REVISION,
    FLUX_FILES,
    flux_snapshot,
    missing_flux_files,
    python_for,
)

CAPTION_MAX_SIDE = 1024


def caption_reference(source, directory):
    with Image.open(source) as image:
        if max(image.size) <= CAPTION_MAX_SIDE:
            return source
        reference = ImageOps.exif_transpose(image).convert("RGB")
        reference.thumbnail(
            (CAPTION_MAX_SIDE, CAPTION_MAX_SIDE), Image.Resampling.LANCZOS
        )
        path = directory / "caption-reference.png"
        reference.save(path)
        return path


def available_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def workflow(kind, prompt, source=None):
    template = files(__package__).joinpath("workflows", f"{kind}.json")
    graphs = json.loads(template.read_text(encoding="utf-8"))
    caption, render = graphs["caption"], graphs["render"]
    seed = secrets.randbelow(2**53)
    caption["upsample"]["inputs"]["prompt"] = prompt
    caption["upsample"]["inputs"]["sampling_mode.seed"] = seed
    render["sample"]["inputs"]["seed"] = seed
    if source is not None:
        caption["image"]["inputs"]["image"] = source.name
        render["image"]["inputs"]["image"] = source.name
    return caption, render


class ComfyRunner:
    def __init__(self, cache):
        self.cache = cache
        self.checkout = cache / f"comfy-{COMFY_REVISION[:7]}"
        self.python = python_for(cache / "comfy-env")
        self.snapshot = flux_snapshot(os.getenv("HF_HUB_CACHE") or cache / "hub")

    @asynccontextmanager
    async def server(self, directory):
        if not self.python.is_file() or not (self.checkout / "main.py").is_file():
            raise RuntimeError("ComfyUI is missing. Run camera-path worker init.")
        if missing := missing_flux_files(self.snapshot):
            raise RuntimeError(
                f"Missing FLUX weights: {', '.join(missing)}. Run worker init."
            )

        config = directory / "models.json"
        config.write_text(
            json.dumps(
                {
                    "worker": {
                        "base_path": str(self.snapshot),
                        **{
                            Path(model).parts[0]: Path(model).parts[0]
                            for model in FLUX_FILES
                        },
                    },
                }
            ),
            encoding="utf-8",
        )
        input_dir, output_dir = directory / "input", directory / "output"
        user_dir = directory / "user"
        web_root = directory / "web"
        for path in (input_dir, output_dir, user_dir, web_root):
            path.mkdir()
        port = available_port()
        with (directory / "comfy.log").open("wb") as log:
            process = await asyncio.create_subprocess_exec(
                self.python,
                self.checkout / "main.py",
                "--listen",
                "127.0.0.1",
                "--port",
                str(port),
                "--disable-auto-launch",
                "--disable-metadata",
                "--bf16-text-enc",
                "--disable-all-custom-nodes",
                "--front-end-root",
                web_root,
                "--input-directory",
                input_dir,
                "--output-directory",
                output_dir,
                "--user-directory",
                user_dir,
                "--extra-model-paths-config",
                config,
                cwd=self.checkout,
                env={**os.environ, "PYTORCH_ENABLE_MPS_FALLBACK": "1"},
                stdout=log,
                stderr=asyncio.subprocess.STDOUT,
            )
            try:
                async with httpx.AsyncClient(
                    base_url=f"http://127.0.0.1:{port}", timeout=30, trust_env=False
                ) as client:
                    async with asyncio.timeout(120):
                        while True:
                            if process.returncode is not None:
                                raise RuntimeError("ComfyUI exited during startup.")
                            try:
                                stats = await client.get("/system_stats", timeout=2)
                                stats.raise_for_status()
                                break
                            except httpx.TransportError:
                                await asyncio.sleep(1)
                    if not any(
                        device["type"] == "mps" for device in stats.json()["devices"]
                    ):
                        raise RuntimeError("ComfyUI did not detect an MPS device.")
                    yield client, input_dir, output_dir
            except (httpx.HTTPError, TimeoutError, RuntimeError) as error:
                log_text = (directory / "comfy.log").read_text(errors="replace")
                raise RuntimeError(f"{error}\n{log_text[-3500:]}") from None
            finally:
                if process.returncode is None:
                    process.terminate()
                    try:
                        await asyncio.wait_for(process.wait(), 10)
                    except TimeoutError:
                        process.kill()
                        await process.wait()

    async def check(self):
        if not self.cache.is_dir():
            raise RuntimeError("ComfyUI is missing. Run camera-path worker init.")
        with TemporaryDirectory(dir=self.cache) as temp:
            async with self.server(Path(temp)) as (client, _, _):
                schema = await client.get("/object_info")
                schema.raise_for_status()
                required = {
                    node["class_type"]
                    for kind, source in (
                        ("generate_image", None),
                        ("edit_image", Path("ref.png")),
                    )
                    for graph in workflow(kind, "", source)
                    for node in graph.values()
                }
                absent = required - schema.json().keys()
                if absent:
                    raise RuntimeError(
                        f"ComfyUI is missing workflow nodes: {sorted(absent)}"
                    )

    @asynccontextmanager
    async def execute(self, graph, source, directory):
        with TemporaryDirectory(dir=directory) as temp:
            async with self.server(Path(temp)) as (client, input_dir, output_dir):
                if source is not None:
                    shutil.copyfile(source, input_dir / source.name)
                response = await client.post("/prompt", json={"prompt": graph})
                if response.status_code == 400:
                    raise RuntimeError(
                        f"ComfyUI rejected the workflow: {response.text[:2000]}"
                    )
                response.raise_for_status()
                prompt_id = response.json()["prompt_id"]
                async with asyncio.timeout(1800):
                    while True:
                        response = await client.get(f"/history/{prompt_id}")
                        response.raise_for_status()
                        if result := response.json().get(prompt_id):
                            break
                        await asyncio.sleep(1)
                if result["status"]["status_str"] != "success":
                    errors = [
                        message[1].get("exception_message")
                        for message in result["status"]["messages"]
                        if message[0] == "execution_error"
                    ]
                    raise RuntimeError(f"ComfyUI execution failed: {errors}")
                yield result["outputs"], output_dir

    async def run(self, kind, prompt, source, directory):
        caption, render = workflow(kind, prompt, source)
        caption_source = None
        if source is not None:
            caption_source = await asyncio.to_thread(
                caption_reference, source, directory
            )
            caption["image"]["inputs"]["image"] = caption_source.name
        # End the captioning process before loading the diffusion model. Moving
        # inactive weights to the CPU does not free unified memory on the Mac.
        async with self.execute(caption, caption_source, directory) as (outputs, _):
            [expanded] = outputs["caption"]["text"]
        render["positive"]["inputs"]["text"] = expanded.strip() or prompt
        async with self.execute(render, source, directory) as (outputs, output_dir):
            [image] = outputs["save"]["images"]
            path = (output_dir / image["subfolder"] / image["filename"]).resolve()
            if not path.is_relative_to(output_dir) or not path.is_file():
                raise RuntimeError("ComfyUI did not create the expected output image.")
            destination = directory / "image.png"
            shutil.move(path, destination)
            return destination
