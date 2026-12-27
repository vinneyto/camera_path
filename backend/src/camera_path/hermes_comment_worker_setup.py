"""Compose and attest the isolated Hermes worker, outside the dialogue dispatcher."""

import asyncio
import json
import os
import signal
from contextlib import suppress
from pathlib import Path

from sqlalchemy.engine import make_url

from camera_path.config import Settings
from camera_path.services.agent_provider_settings import (
    AgentProviderStore,
    ManagedProviderSnapshot,
    ProbeStatus,
)
from camera_path.services.hermes_comment_process import run_isolated_worker
from camera_path.services.io import finish_on_cancel

# A cold container overlay can take tens of seconds to attest the checkout.
STARTUP_GIT_TIMEOUT = 60
PROVIDER_CHECK_TIMEOUT = 5
# Includes checkout attestation and a fresh Hermes process, not just HTTP I/O.
CONNECTION_TEST_TIMEOUT = 30
BASE_ENV = {"PATH": os.defpath, "LANG": "C.UTF-8"}
# Startup-only inputs owned by launch.py. Forward these verbatim, not the backend
# environment, and leave validation, credentials and egress selection to the worker.
WORKER_INPUTS = (
    "CAMERA_PATH_HERMES_COMMENT_PROVIDER",
    "CAMERA_PATH_HERMES_COMMENT_API_MODE",
    "CAMERA_PATH_HERMES_COMMENT_BASE_URL",
    "CAMERA_PATH_HERMES_COMMENT_MODEL",
    "CAMERA_PATH_HERMES_COMMENT_API_KEY",
)


class HermesCommentWorkerSetup:
    def __init__(self, settings: Settings, provider_store: AgentProviderStore | None = None):
        self.provider_store = provider_store
        if settings.hermes_comment_runtime_dir is None:
            raise ValueError("Set HERMES_COMMENT_RUNTIME_DIR to the pinned runtime checkout")
        self.runtime = settings.hermes_comment_runtime_dir.resolve(strict=True)
        self.integration = (
            settings.hermes_comment_integration_dir
            or (Path(__file__).resolve().parents[3] / "integrations/hermes-comment-agent")
        ).resolve(strict=True)
        self.python = (
            settings.hermes_comment_python or self.runtime / ".venv/bin/python"
        ).absolute()
        self._launcher = (str(self.python), "-IB", str(self.integration / "launch.py"))
        self._worker_env = (
            {}
            if provider_store is not None and provider_store.configured
            else {name: os.environ[name] for name in WORKER_INPUTS if name in os.environ}
        )

    def protect_database(self, database: Path) -> None:
        # Do not place a sensitive SQLite file inside anything readable by the worker.
        for path in (self.runtime, self.python.parent.parent, self.python.resolve().parent.parent):
            if database.is_relative_to(path):
                raise ValueError("The SQLite database must be outside the worker runtime")

    def prepare(
        self, folder: Path, fd: int, lifetime: int, deadline: int
    ) -> tuple[tuple[str, ...], dict[str, str]]:
        return (
            (*self._launcher, str(self.runtime), str(fd), str(lifetime), str(deadline)),
            {**self._job_env(folder), **self._worker_env},
        )

    def prepare_managed(
        self, folder: Path, fd: int, lifetime: int, deadline: int, *, probe: bool = False
    ) -> tuple[tuple[str, ...], dict[str, str]]:
        return (
            (
                *self._launcher,
                str(self.runtime),
                str(fd),
                str(lifetime),
                str(deadline),
                "--probe-provider" if probe else "--managed-provider",
            ),
            self._job_env(folder),
        )

    @staticmethod
    def _job_env(folder: Path) -> dict[str, str]:
        return {
            **BASE_ENV,
            "HOME": str(folder),
            "TMPDIR": str(folder),
            "HERMES_HOME": str(folder / "home"),
            "HERMES_INSTALL_STATE_DIR": str(folder / "install"),
            "HERMES_DISABLE_LAZY_INSTALLS": "1",
        }

    async def verify_pinned_runtime(self) -> None:
        # Upstream also loads checkout-local .env, which git status ignores.
        dotenv = self.runtime / ".env"
        if dotenv.exists() or dotenv.is_symlink():
            raise ValueError("The dedicated comment runtime cannot contain a .env file")
        url, revision = (self.integration / "runtime.lock").read_text().splitlines()
        for args, expected in (
            (("rev-parse", "HEAD"), revision),
            (("remote", "get-url", "origin"), url),
            (("status", "--porcelain", "--untracked-files=all"), ""),
        ):
            if await self._git(*args) != expected:
                raise ValueError(
                    "The Hermes comment runtime must be a clean checkout of runtime.lock"
                )
        if not self.python.is_file() or not os.access(self.python, os.X_OK):
            raise ValueError("The pinned Hermes comment interpreter is not installed")

    async def verify_runtime(self) -> None:
        await self.verify_pinned_runtime()
        if self.provider_store is not None and await self.provider_store.uses_managed_settings():
            return
        if (
            await self._probe(
                *self._launcher,
                "--check-provider",
                env={**BASE_ENV, **self._worker_env},
                timeout=PROVIDER_CHECK_TIMEOUT,
            )
            is None
        ):
            raise ValueError("Invalid comment agent provider, API mode, model, base URL or API key")

    async def _git(self, *args: str) -> str | None:
        return await self._probe(
            "git",
            "-c",
            f"safe.directory={self.runtime}",
            "-c",
            "core.fsmonitor=false",
            "--no-optional-locks",
            "-C",
            str(self.runtime),
            *args,
            env={**BASE_ENV, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull},
            timeout=STARTUP_GIT_TIMEOUT,
        )

    @staticmethod
    async def _probe(*args: str, env: dict[str, str], timeout: int) -> str | None:
        probe = None

        async def start():
            nonlocal probe
            probe = await asyncio.create_subprocess_exec(
                *args,
                env=env,
                start_new_session=True,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )

        try:
            async with asyncio.timeout(timeout):
                await finish_on_cancel(start())
                stdout, _ = await probe.communicate()
                return stdout.decode().strip() if probe.returncode == 0 else None
        finally:
            if probe is not None and probe.returncode is None:
                with suppress(ProcessLookupError):
                    os.killpg(probe.pid, signal.SIGKILL)
                await finish_on_cancel(probe.communicate())


async def send_provider_snapshot(
    writer: asyncio.StreamWriter, snapshot: ManagedProviderSnapshot
) -> None:
    assert snapshot.api_key is not None
    # The key travels only on the inherited socket: no argv, environment or files.
    writer.write(
        (
            json.dumps(
                {
                    "model": snapshot.model,
                    "api_key": snapshot.api_key.get_secret_value(),
                }
            )
            + "\n"
        ).encode("ascii")
    )
    await writer.drain()


async def probe_managed_provider(
    settings: Settings, snapshot: ManagedProviderSnapshot
) -> ProbeStatus:
    if snapshot.api_key is None:
        return "missing_key"

    ready = False

    async def exchange(reader, writer) -> ProbeStatus:
        nonlocal ready
        await send_provider_snapshot(writer, snapshot)
        ready = await reader.readline() == b'{"ready":true}\n'
        if not ready:
            return "runtime_unavailable"
        if await reader.readline() == b'{"connected":true}\n':
            return "connected"
        return "connection_failed"

    try:
        async with asyncio.timeout(CONNECTION_TEST_TIMEOUT):
            worker = HermesCommentWorkerSetup(settings)
            database = make_url(settings.database_url)
            if database.get_backend_name() == "sqlite" and database.database not in (
                None,
                ":memory:",
            ):
                worker.protect_database(Path(database.database).resolve())
            await worker.verify_pinned_runtime()
            outcome = await run_isolated_worker(
                lambda *args: worker.prepare_managed(*args, probe=True),
                CONNECTION_TEST_TIMEOUT,
                exchange,
            )
            if outcome is not None:
                return outcome
    except Exception:
        # Attestation, isolation, transport and provider errors are never surfaced.
        pass
    return "connection_failed" if ready else "runtime_unavailable"
