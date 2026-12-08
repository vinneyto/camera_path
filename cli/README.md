# External agent CLI

On Linux or macOS, install the CLI with `uv sync --frozen --project cli --no-dev` from the
repository root. Use `cli/.venv/bin/camera-path-agent`. For command allowlists,
use the absolute executable path from an administrator-owned installation and
authorize individual subcommands. Keep the executable's Python environment under
the same administrator control.

The administrator sets the destination and key path in
`/etc/camera-path/agent.toml`. Keep the CLI installation and this file outside
the agent's write access. Remote connections use HTTPS. A backend on the same
host can use a literal HTTP loopback address.

```toml
api_url = "https://api.camerapath.dev"
key_file = "/home/camera-agent/.config/camera-path/agent.key"
```

On a remote host, have the editor issue an **Agent** key and place it in the
configured file through a trusted channel. The file belongs to the agent and
has mode `0600`. Use the local bootstrap flow below if the backend is on the
same Linux host. Keep the key out of command text, environment variables and logs.

## Instructions for the agent

Create a job definition in a JSON file. The Job API execution skill and OpenAPI
describe the pass types and named outputs. [Job execution skill][job-skill]

```json
{
  "name": "Generate a chair image",
  "definition": {
    "schema_version": 1,
    "passes": [
      {"type": "generate_image", "id": "image", "input": {"prompt": "A wooden chair"}}
    ]
  }
}
```

Run `create` first and set `JOB_ID` to the `id` returned in its JSON response.

```sh
camera-path-agent create job.json
camera-path-agent start "$JOB_ID"
camera-path-agent status "$JOB_ID"
```

`create -` reads the definition from stdin. Each successful command writes one
JSON response to stdout. Errors go to stderr with a nonzero exit status.
If a write times out, inspect job state before retrying. The server may have
accepted it. The CLI requires a key file for every command. It uses the
existing API permissions and job-status visibility.

## Local key issuance on Linux

Use separate Linux users for the backend services and the agent. Apply
`uv run alembic upgrade head` and initialize the editor before provisioning.
Start `camera-path-agent-issuer` as a separate backend service with the same
private settings and database as the API. Pass the agent's non-root numeric UID.

Create a socket directory such as `/run/camera-path`, owned by the issuer's
service user with mode `2750` and a group shared with the agent. The set-group-ID
bit gives the socket the directory's group. The issuer creates a `0660` socket
and checks the connected process's UID. Only the backend service account needs
access to the database and signing secret.

```sh
camera-path-agent-issuer --agent-uid "$(id -u camera-agent)" \
  --socket /run/camera-path/agent-keys.sock
```

Run the following separate bootstrap tool as the authorized agent user on the
backend host. It uses the Unix socket and needs no Camera Path login or existing key.
It saves the newly issued key at the given path without printing it. The parent
directory belongs to the agent and has mode `0700`.

```sh
camera-path-agent-bootstrap --socket /run/camera-path/agent-keys.sock \
  --key-file /home/camera-agent/.config/camera-path/agent.key
```

Repeated bootstrap calls keep an existing valid-format file. Use `--rotate`
after editor credential changes, key loss or a failed rotation. A successful
issuance replaces the prior managed key for that UID. The editor can revoke the
managed key in **Profile & settings → API keys**. To cut off the agent's access,
stop its issuer or remove the UID from the deployment first, then revoke the key.
If an issuer was killed and its socket file remains, confirm the service has
stopped before removing the stale socket and restarting it.

[job-skill]: https://api.camerapath.dev/skills/camera-path-job-execution/v1/SKILL.md
