"""One Camera Path-owned Hermes worker. Requires an inherited connected IPC descriptor."""

import json
import os
import socket
import sys
import threading
from pathlib import Path

MAX_REQUEST = 128 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
ALLOWED = {"read_thread", "read_scene", "create_proposal"}


def run(runtime, ipc, deadline, profile):
    from run_agent import AIAgent
    from tools.registry import registry
    from tools.schema_sanitizer import sanitize_tool_schemas

    lock = threading.Lock()

    def handler(name):
        def call(args, **_):
            encoded = (
                json.dumps({"tool": name, "args": args}, allow_nan=False) + "\n"
            ).encode()
            if len(encoded) > MAX_REQUEST:
                return '{"error":"Tool arguments exceed the private transport limit"}'
            with lock:
                ipc.write(encoded)
                ipc.flush()
                response = ipc.readline(MAX_RESPONSE + 1)
            if (
                not response
                or len(response) > MAX_RESPONSE
                or not response.endswith(b"\n")
            ):
                raise RuntimeError("Private IPC response was lost")
            return response.decode()

        return call

    toolset = profile["toolset"]
    tools = profile["tools"]
    if len(tools) != len(ALLOWED) or {tool["name"] for tool in tools} != ALLOWED:
        raise ValueError("Invalid Camera Path profile tool set")
    for tool in tools:
        registry.register(
            name=tool["name"],
            toolset=toolset,
            schema=tool,
            handler=handler(tool["name"]),
            strict_args=True,
        )
    if not Path(sys.modules["run_agent"].__file__).resolve().is_relative_to(runtime):
        raise ValueError("Hermes must load from the pinned runtime source")
    agent = AIAgent(
        provider="custom",
        api_mode="chat_completions",
        base_url=os.environ["CP_COMMENT_BASE_URL"],
        api_key=os.environ.pop("CP_COMMENT_PROVIDER_KEY"),
        model=os.environ["CP_COMMENT_MODEL"],
        enabled_toolsets=[toolset],
        quiet_mode=True,
        skip_context_files=True,
        skip_memory=True,
        skip_background_review=True,
        load_soul_identity=False,
        checkpoints_enabled=False,
        max_iterations=10,
        run_budget_seconds=deadline,
        cwd=str(Path.cwd()),
    )
    expected = sanitize_tool_schemas(
        [{"type": "function", "function": tool} for tool in tools]
    )
    expected = {
        entry["function"]["name"]: entry["function"]["parameters"] for entry in expected
    }
    if (
        len(agent.tools) != len(expected)
        or {
            entry["function"]["name"]: entry["function"]["parameters"]
            for entry in agent.tools
        }
        != expected
    ):
        raise RuntimeError(
            "Effective Hermes tool schemas differ from the Camera Path allowlist"
        )
    result = agent.run_conversation(
        "Process the bound Camera Path comment using only your three job tools.",
        system_message=profile["instructions"],
    )
    outcome = "failed"
    if result.get("completed") is True and not result.get("failed"):
        try:
            value = json.loads(result.get("final_response") or "null")
        except (ValueError, TypeError):
            value = None
        if (
            isinstance(value, dict)
            and set(value) == {"outcome"}
            and value["outcome"] in ("ambiguous", "unsupported")
        ):
            outcome = value["outcome"]
    # Success is established only by the backend's prior proposal write/readback,
    # never by the response text or the worker's exit status.
    ipc.write((json.dumps({"done": outcome}) + "\n").encode())
    ipc.flush()


def main():
    runtime = Path(sys.argv[1]).resolve(strict=True)
    dotenv = runtime / ".env"
    if dotenv.exists() or dotenv.is_symlink():
        raise ValueError("The dedicated comment runtime cannot contain a .env file")
    fd, deadline = int(sys.argv[2]), int(sys.argv[3])
    folder = Path.cwd()
    integration = Path(__file__).resolve().parent
    sys.path.insert(0, str(integration))  # Python -I excludes the script directory.
    from containment import contain

    sys.path.pop(0)

    # These are job-local and are set by Camera Path before any Hermes import.
    home = Path(os.environ["HERMES_HOME"])
    install = Path(os.environ["HERMES_INSTALL_STATE_DIR"])
    for path in (home, install):
        if path.parent != folder or path.exists():
            raise ValueError("Worker state must be fresh and job-local")
        path.mkdir(mode=0o700)
    (home / "config.yaml").write_text(
        'model:\n  supports_vision: false\ntools:\n  tool_search:\n    enabled: "off"\n'
        "compression:\n  enabled: false\nauxiliary:\n  title_generation:\n    enabled: false\n",
        encoding="utf-8",
    )
    profile = json.loads((integration / "profile.json").read_text())
    sys.path.insert(0, str(runtime))
    os.environ["HERMES_SINGLE_QUERY_SESSION"] = "1"
    os.set_inheritable(fd, False)
    with socket.socket(fileno=fd) as peer, peer.makefile("rwb") as ipc:
        contain(
            runtime, folder, integration, int(os.environ["CP_COMMENT_PROVIDER_PORT"])
        )
        run(runtime, ipc, deadline, profile)


if __name__ == "__main__":
    main()
