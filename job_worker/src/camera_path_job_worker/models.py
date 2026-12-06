"""Run model-specific adapters in independent Python environments."""

import asyncio
import json
import os
from pathlib import Path

from .comfy import ComfyRunner
from .setup_models import TRELLIS_REVISION, cache_dir, initialize, python_for

BRIDGE = Path(__file__).with_name("model_bridge.py").resolve()
CAPABILITIES = {"painter": "generate_image", "trellis": "generate_model"}


def download_weights(root):
    initialize(root, legacy_only=True)


class LocalModels:
    def __init__(self, root):
        self.root = root
        self.cache = cache_dir(root)
        self.comfy = ComfyRunner(self.cache)

    async def _call(self, tool, action, *args, request=None, managed=True):
        directory = self.root / ("painter" if tool == "painter" else "generation")
        executable = python_for(directory / ".venv")
        env = os.environ.copy()
        trellis_env = self.cache / "trellis-env"
        if tool == "trellis" and managed:
            executable = python_for(trellis_env)
            env["GENERATION_TRELLIS_PORT_DIR"] = str(
                self.cache / f"trellis-{TRELLIS_REVISION[:7]}"
            )
            env["GENERATION_MODEL_DIR"] = str(
                self.cache / "trellis-models/trellis-text-base"
            )
            env["GENERATION_IMAGE_MODEL_DIR"] = str(
                self.cache / "trellis-models/trellis-image-large"
            )
        if not executable.is_file():
            preparation = "download-weights" if tool == "painter" else "worker init"
            raise RuntimeError(
                f"{tool} isn't installed. Run camera-path {preparation}."
            )
        proc = await asyncio.create_subprocess_exec(
            executable,
            BRIDGE,
            action,
            *args,
            stdin=asyncio.subprocess.PIPE
            if request is not None
            else asyncio.subprocess.DEVNULL,
            cwd=directory,
            env=env,
        )
        try:
            await proc.communicate(request)
        except asyncio.CancelledError:
            if proc.returncode is None:
                proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except TimeoutError:
                proc.kill()
                await proc.wait()
            raise
        if proc.returncode:
            raise RuntimeError(f"{tool} {action} failed")

    async def readiness(self):
        ready = []
        self.managed_trellis_ready = False
        for tool, capability in CAPABILITIES.items():
            try:
                await self._call(tool, "check")
            except RuntimeError as error:
                print(error, flush=True)
                if tool != "trellis":
                    continue
                try:
                    await self._call(tool, "check", managed=False)
                except RuntimeError as legacy_error:
                    print(legacy_error, flush=True)
                    continue
            else:
                self.managed_trellis_ready = tool == "trellis"
            ready.append(capability)
        return ready

    async def pass_readiness(self):
        if not self.managed_trellis_ready:
            return False
        try:
            await self.comfy.check()
        except (OSError, ValueError, RuntimeError) as error:
            print(f"Pass jobs unavailable: {error}", flush=True)
            return False
        return True

    async def run_comfy(self, kind, prompt, source, directory):
        return await self.comfy.run(kind, prompt, source, directory)

    async def run(self, command, attempt, parameters, directory):
        tool = {command: tool for tool, command in CAPABILITIES.items()}[command]
        await self._call(
            tool,
            "infer",
            str(directory),
            managed=self.managed_trellis_ready,
            request=json.dumps(
                {"schema_version": 1, "job_id": attempt, "input": parameters}
            ).encode(),
        )
        return json.loads((directory / f"{attempt}.event.json").read_text())
