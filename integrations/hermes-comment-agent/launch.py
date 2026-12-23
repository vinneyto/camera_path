#!/usr/bin/env python3
"""Load the checked-in profile into a fresh Hermes home and run one turn."""

import argparse
import json
import os
import tempfile
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator

from camera_path_api import CameraPath, Rejected, origin
from job import Job
from workers import HERE, Renderer, Sculta


NAMES = frozenset({"read_thread", "read_scene", "inspect_model", "sculta", "render_scene", "create_proposal"})
PROFILE_FILE = "profile.yaml"


def load_profile(path):
    try:
        profile = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError:
        raise Rejected("Invalid profile YAML") from None
    if not isinstance(profile, dict):
        raise Rejected("Profile YAML must be a mapping")
    if (profile["version"], profile["name"]) != (1, "camerapath-comment"):
        raise Rejected("Unsupported profile")
    tools = profile["tools"]
    if len(tools) != len(NAMES) or {tool["name"] for tool in tools} != NAMES:
        raise Rejected("Unexpected profile tool surface")
    for schema in [profile["job"], *(tool["parameters"] for tool in tools)]:
        Draft202012Validator.check_schema(schema)
        if schema.get("additionalProperties") is not False:
            raise Rejected("Unrestricted tool parameters")
    return profile


def tool_handler(job, tool):
    validate = Draft202012Validator(tool["parameters"])
    execute = getattr(job, tool["name"])

    def handler(args, **_):
        if not validate.is_valid(args):
            return json.dumps({"error": "Arguments are outside this tool's schema"})
        with job.lock:
            try:
                job.remaining(15)
                result = execute(**args)
                if isinstance(result, dict) and result.get("_multimodal"):
                    return result
                return json.dumps(result, ensure_ascii=False, allow_nan=False)
            except Rejected as err:
                return json.dumps({"error": str(err)})
            except (OSError, ValueError, TypeError, KeyError):
                return json.dumps({"error": "The private input or worker was unavailable"})

    return handler


def hermes_turn(profile, job, base_url, model, key):
    # Engine imports occur after HERMES_HOME is assigned by main(). No gateway,
    # user plugins, memory, or other Hermes profiles are loaded by this entrypoint.
    from run_agent import AIAgent
    from tools.registry import registry
    from tools.schema_sanitizer import sanitize_tool_schemas

    toolset = profile["name"]
    for tool in profile["tools"]:
        registry.register(name=tool["name"], toolset=toolset, schema=tool,
                          handler=tool_handler(job, tool), strict_args=True)
    agent = AIAgent(
        provider="custom", api_mode="chat_completions", base_url=base_url,
        api_key=key, model=model, enabled_toolsets=[toolset], quiet_mode=True,
        skip_context_files=True, skip_memory=True, skip_background_review=True,
        load_soul_identity=False, checkpoints_enabled=False, max_iterations=18,
        run_budget_seconds=job.remaining(260), cwd=str(job.folder),
    )
    actual = [entry["function"] for entry in agent.tools]
    job.record("advertised-tools", actual)
    normalized = sanitize_tool_schemas([{"type": "function", "function": tool} for tool in profile["tools"]])
    expected = {entry["function"]["name"]: entry["function"]["parameters"] for entry in normalized}
    if len(actual) != len(expected) or {entry["name"]: entry["parameters"] for entry in actual} != expected:
        names = ", ".join(sorted(entry["name"] for entry in actual)) or "none"
        raise Rejected(f"Installed Hermes loaded unexpected tool schemas ({names}); turn was not started")
    result = agent.run_conversation(
        "Inspect the authorized comment and prepare a local, unapplied draft only if the request is clear.",
        system_message=profile["instructions"],
    )
    if result.get("completed") is not True or result.get("failed"):
        raise Rejected("Hermes turn did not complete; no publication attempted")
    return result.get("final_response") or ""


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api", required=True, help="Camera Path API origin")
    for name in ("project", "thread", "message"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--api-key-file", type=Path, required=True, help="Existing authorized local agent key")
    parser.add_argument("--model-url", required=True, help="Approved OpenAI-compatible provider base (including /v1)")
    parser.add_argument("--model", required=True, help="Model that supports images in tool messages")
    parser.add_argument("--model-key-file", type=Path, help="Required except for a loopback model")
    parser.add_argument("--asset-origin", action="append", default=[], help="Permitted signed storage origin; repeat if needed")
    parser.add_argument("--jobs-dir", type=Path, required=True, help="Existing private directory outside the checkout")
    parser.add_argument("--sculta-image", help="Immutable local Podman image ID (sha256:...)")
    parser.add_argument("--chromium", default="", help="Installed Chromium path; defaults to Playwright browser")
    parser.add_argument("--publish-fixture", action="store_true", help="Opt in to one publication on disposable 127.0.0.1 API")
    return parser.parse_args()


def read_key(path):
    with path.open(encoding="utf-8") as key_file:
        if os.fstat(key_file.fileno()).st_mode & 0o077:
            raise Rejected("Credential file permissions must exclude group and other users")
        key = key_file.read(8193).strip()
    if not key or len(key) > 8192 or any(ch.isspace() for ch in key):
        raise Rejected("Invalid credential file")
    return key


def main():
    args = parse_args()
    os.umask(0o077)
    try:
        jobs = args.jobs_dir.resolve(strict=True)
        if jobs.stat().st_uid != os.getuid() or jobs.stat().st_mode & 0o077 or jobs.is_relative_to(HERE.parent.parent):
            raise Rejected("Use an operator-owned private jobs directory outside the repository")
        client = CameraPath(args.api, read_key(args.api_key_file), args.project, args.thread, args.asset_origin)
        if args.publish_fixture and not client.base.startswith("http://127.0.0.1:"):
            raise Rejected("Fixture publication requires a dedicated loopback API")
        provider = origin(args.model_url)
        if not args.model_key_file and not provider.startswith("http://127.0.0.1:"):
            raise Rejected("Configure credentials for the approved model endpoint")
        model_key = read_key(args.model_key_file) if args.model_key_file else "loopback"
        folder = Path(tempfile.mkdtemp(prefix="comment-", dir=jobs))
        home = folder / "camerapath-comment"
        home.mkdir(mode=0o700)
        manifest = home / PROFILE_FILE
        manifest.write_bytes((HERE / PROFILE_FILE).read_bytes())
        # Do not inherit env credentials, alternate profile/plugin roots or gateway settings.
        for name in tuple(os.environ):
            if name not in {
                "PATH", "LANG", "LC_ALL", "HOME", "XDG_RUNTIME_DIR", "SSL_CERT_FILE",
                "SSL_CERT_DIR", "HERMES_INSTALL_STATE_DIR",
            }:
                del os.environ[name]
        os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
        os.environ["HERMES_HOME"] = str(home)
        # This launcher requires a vision endpoint. Tell Hermes explicitly: a
        # custom model name may be absent from capability catalogs, which would
        # otherwise silently reduce inspection images to text.
        (home / "config.yaml").write_text(
            'model:\n  supports_vision: true\ntools:\n  tool_search:\n    enabled: "off"\n', encoding="utf-8",
        )
        profile = load_profile(manifest)
        job = Job(client, args.message, folder, Sculta(args.sculta_image), Renderer(args.chromium))
        Draft202012Validator(profile["job"]).validate(job.binding)
        job.record("binding", job.binding)
        print(json.dumps({"job_dir": str(folder), "mode": "fixture" if args.publish_fixture else "preview"}), flush=True)
        final = hermes_turn(profile, job, args.model_url, args.model, model_key)
        result = {"state": "local_draft" if job.draft else "no_draft", "frames": sorted(job.frames), "response": final}
        if args.publish_fixture and job.draft:
            result["publication"] = job.publish()
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Rejected as err:
        print(json.dumps({"error": str(err), "note": "If publication had started, inspect receipts and GETs before doing anything else."}))
        return 1
    except (ImportError, OSError, TypeError, ValueError, KeyError):
        print(json.dumps({"error": "Cannot load the installed engine, profile, or required inputs"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
