"""Generate the agent CLI command catalogue from the backend OpenAPI contract."""

import argparse
import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DESTINATION = ROOT / "cli/src/camera_path_cli/agent_operations.json"
CLIENT_RESOURCES = (
    "/projects",
    "/jobs",
    "/library",
    "/profile/settings",
    "/capabilities/project-timeline",
)
APPROVED_LOCAL_AGENT = "approved-local-agent"
LOCAL_AGENT_401 = "Valid editor session or operator-approved local agent API key required."
LOCAL_COMMENT_CLIENT = "self-issued-local-client"
LOCAL_COMMENT_CLIENT_401 = "Valid editor session or self-issued local client API key required."


def operation_auth(operation: dict) -> str:
    security = operation.get("security", [])
    marker = operation.get("x-camera-path-auth")
    responses = operation["responses"]
    denial = responses.get("401", {}).get("description")
    if security == [] and "x-camera-path-auth" not in operation and "401" not in responses:
        return "public"
    if security == [{"HTTPBearer": []}]:
        if marker == APPROVED_LOCAL_AGENT and denial == LOCAL_AGENT_401:
            return APPROVED_LOCAL_AGENT
        if marker == LOCAL_COMMENT_CLIENT and denial == LOCAL_COMMENT_CLIENT_401:
            return LOCAL_COMMENT_CLIENT
        if "x-camera-path-auth" not in operation:
            if denial == "Valid editor JWT required.":
                return "editor"
            if denial == "Valid editor session or agent API key required.":
                return "agent"
    raise ValueError(f"Unrecognized authentication for {operation['operationId']}")


def generate() -> str:
    schema = json.loads((ROOT / "backend/openapi.json").read_text())
    if schema.get("security"):
        raise ValueError("Default OpenAPI authentication is not supported by the agent catalogue")
    operations = {}
    for path, methods in schema["paths"].items():
        if not path.startswith("/api/v1/"):
            continue
        resource = path.removeprefix("/api/v1")
        if not any(
            resource == prefix or resource.startswith(f"{prefix}/") for prefix in CLIENT_RESOURCES
        ):
            continue
        for method, operation in methods.items():
            name = operation["operationId"]
            auth = operation_auth(operation)
            if auth == "editor":
                continue
            command: dict[str, Any] = {
                "method": method.upper(),
                "path": resource[1:],
                "summary": operation["summary"],
            }
            if auth in {APPROVED_LOCAL_AGENT, LOCAL_COMMENT_CLIENT}:
                command["auth"] = auth
            for parameter in operation.get("parameters", []):
                location, key = parameter["in"], parameter["name"]
                if location == "path":
                    command.setdefault("path_parameters", []).append(key)
                elif location == "header" and key == "If-Match" and parameter["required"]:
                    command["revision"] = True
                elif (
                    location == "query"
                    and parameter["schema"]["type"] == "boolean"
                    and not parameter["required"]
                ):
                    command.setdefault("boolean_queries", []).append(key)
                else:
                    raise ValueError(f"Unsupported CLI parameter in {name}: {location} {key}")
            if body := operation.get("requestBody"):
                if set(body["content"]) != {"application/json"} or not body["required"]:
                    raise ValueError(f"Unsupported CLI request body in {name}")
                command["body"] = True
            for status, response in operation["responses"].items():
                if not status.startswith("2") or status == "204":
                    continue
                content = response.get("content", {})
                if "text/event-stream" in content:
                    command["output"] = "sse"
                elif "application/json" not in content:
                    command["output"] = "binary"
            if name in operations:
                raise ValueError(f"Duplicate OpenAPI operation ID: {name}")
            operations[name] = command
    entries = [
        f"  {json.dumps(name)}: {json.dumps(command)}"
        for name, command in sorted(operations.items())
    ]
    return "{\n" + ",\n".join(entries) + "\n}\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Check the committed catalogue")
    if parser.parse_args().check:
        if DESTINATION.read_text() != generate():
            parser.exit(
                1, "Run python cli/generate_agent_operations.py to refresh the catalogue.\n"
            )
    else:
        DESTINATION.write_text(generate())
