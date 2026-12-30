# Camera Path

Monorepo for an AI-assisted 3D camera-path editor.

Backend behavior is defined by its Python models, routes, services and tests.
OpenAPI and the generated frontend client describe the HTTP interface.

```text
camera_path/
├── backend/     # FastAPI application, geometry compiler, agent and tests
├── frontend/    # Next.js camera-path editor
├── cli/         # Agent and inference worker CLIs
├── job_worker/  # Local pass worker, ComfyUI, Trellis and legacy Painter
├── infra/       # AWS deployment
└── integration/ # HTTP integration and legacy compatibility tests
```

## Run the published container images

GitHub Actions builds and smoke-tests the frontend and backend images for Linux AMD64.
Successful runs on `main` publish `ghcr.io/vinneyto/camera_path-frontend` and
`ghcr.io/vinneyto/camera_path-backend` with `latest` and `sha-<full-commit-sha>` tags.
Set `CAMERA_PATH_IMAGE_TAG` to a SHA tag to deploy the same revision of both services or roll back.
If the database has private comment originals, follow the
[code rollback preflight](backend/docs/comment-file-attachments.md#code-rollback-with-retained-originals-sqlite)
before starting an older backend against retained data.

On the deployment machine, download [compose.images.yml](compose.images.yml) and put your
backend settings in `camera-path.env` alongside it. See the [backend environment example](backend/.env.example)
for the settings supported by the backend. The default SQLite path inside the container is
`/data/camera_path.sqlite3` and the local Library path is `/data/library`. Both live on the
external Docker volume. For S3, use the backend's normal AWS settings. Set
`CAMERA_PATH_BACKEND_ENV_FILE` to use a different environment file and `CAMERA_PATH_DATA_VOLUME`
to attach an existing Docker volume. A host directory can also be mounted at `/data` if its
permissions are writable by the backend container user (UID and GID `10001`).

```bash
docker volume create camera-path-data
docker compose -f compose.images.yml pull
docker compose -f compose.images.yml run --rm --no-deps backend alembic upgrade head
docker compose -f compose.images.yml up -d
```

For a new database, create the first editor with
`docker compose -f compose.images.yml run --rm --no-deps backend editor-create EMAIL`.
For an existing deployment, stop the backend before applying migrations to its SQLite database.
The Compose file connects the frontend to the backend over its service network and exposes the
frontend on `127.0.0.1:3000`. Set `CAMERA_PATH_FRONTEND_BIND` to use a different host address and
port. `CAMERA_PATH_BACKEND_URL` can point the frontend to a separately hosted backend at runtime.
For production login, serve the frontend over HTTPS through a proxy that forwards the original
`Host` and `X-Forwarded-Proto` headers, and configure the backend for production authentication.

GHCR starts new packages as private. A repository maintainer can make each package public in its
package settings to allow anonymous pulls. For private images, authenticate on the deployment
machine with a GitHub personal access token (classic) that has `read:packages` and access to both
packages.

## Local development

Install `uv`, Node.js 24 or newer, and Docker
with Compose. Open the repository root in VS Code and choose **Tasks: Run Task**.

1. **Dev Setup** installs the Python and npm dependencies, creates missing
   environment files and runs the database migrations.
   For a new database it prompts for the editor's email and password. On Apple
   Silicon it offers to prepare the ComfyUI and Trellis model environments and weights.
2. **Dev Start** launches **Dev Frontend**, **Dev Backend**, and Mailpit. Inference
   is optional and runs in a separate **Dev Local Inference** task after device login.
3. Open [the editor](http://127.0.0.1:3000), and use [Mailpit](http://127.0.0.1:8025)
   if an email code is needed. Sign in to the CLI against this dev instance:

   ```bash
   uv run --project cli camera-path --profile dev login
   ```

   Compare the code in the terminal and browser before approving. Run
   **Dev Local Inference**, or use the CLI manually:

   ```bash
   uv run --project cli camera-path --profile dev worker
   ```

   Prepare or resume model setup with `uv run --project cli camera-path worker init`.
   See [the local worker setup](job_worker/README.md) for the Hugging Face access
   requirement, cache location and legacy Painter setup.

Run the application from a terminal instead with `./scripts/dev.sh setup` and
`./scripts/dev.sh start`. Ctrl+C stops its application processes. Mailpit stays
up. For separate terminals, run `./scripts/dev.sh infrastructure` once, then
`./scripts/dev.sh frontend` and `./scripts/dev.sh backend`.

New clones use SQLite and file storage under `backend/.dev/`. The setup
preserves an existing explicit image provider selection. Set
`CAMERA_PATH_IMAGE_GENERATION_PROVIDER=painter` in `backend/.env` for local
Painter, `openai` for server-side image generation, or `none` to
disable image jobs. This selection is separate from the chat model.

Choose unique ports if running dev clones simultaneously. Set the same
environment for app start, CLI login and worker:

```bash
export CAMERA_PATH_DEV_BACKEND_PORT=8019 CAMERA_PATH_DEV_FRONTEND_PORT=3019
./scripts/dev.sh start
```

Always pass `--profile dev` during development; the CLI otherwise targets
production. After pulling a schema change, run `./scripts/dev.sh migrate`.
See [backend](backend/README.md) and [frontend](frontend/README.md) setup docs
and the [Trellis](job_worker/trellis/README.md) and [Painter](job_worker/painter/README.md)
runner docs.

## Update a pull request branch

From a clean checkout of the pull request branch with the backend and frontend
development dependencies installed, fetch the base and prepare a merge:

```bash
git fetch origin main
python scripts/merge_generated.py FETCH_HEAD
```

The command merges the selected commit without committing or pushing. If Git
reports conflicts in handwritten source files, resolve and stage those files,
then run `python scripts/merge_generated.py --continue`. It regenerates the
OpenAPI schema, CLI operation catalogue, frontend HTTP client/types and frontend
module map from the merged sources, including when those generated files have
conflicts. It stages only generator-owned paths. Move any untracked files out
of those paths before continuing. Do not select one branch's generated output
or resolve generated JSON by hand.

Review `git diff --cached`, run the relevant tests and commit the merge. If a
generator fails, the helper restores the generated working copies without
changing the index or your staged resolutions. Fix the failure and rerun
`--continue`, or use `git merge --abort` to abandon the merge. GitHub's web merge
does not run this local command.

## External agents

Use `camera-path-agent` to work with projects, scenes, trajectories, timelines,
chat, library assets, jobs and viewer settings through the client API.
The [agent setup guide](cli/README.md) covers remote use with
an API key and local key issuance on the Linux backend host.

## AWS infrastructure

See [infra/README.md](infra/README.md) for the CDK stack, GitHub-based EC2 releases,
SQLite recovery and local access to the S3 library.

## Experimental LiDAR timeline

Select a trajectory, choose **LiDAR: Add** in the command palette, then edit **Vertical angle (°)**,
**Azimuth samples**, and **Elevation samples** in its controls. Apply saves the
configuration to the project. The timeline has exactly one presence marker at
position zero; removing that marker disables the sensor. Settings are static for
the whole trajectory, with no interpolation or additional LiDAR keyframes.

The horizontal span is 360°. A vertical angle of 60° samples elevation from
−30° to +30°, leaving both polar caps out. Width and height are angular sample
counts; rays run through bin centers. Defaults are 512 × 32 rays over 60°.
The origin and basis follow the evaluated trajectory camera (+X right, +Y up,
−Z forward), including aim and orientation tracks. Hit spheres are visible both
in trajectory overview and in camera playback, regardless of inspector selection.

Both WebGL/Spark and WebGPU use the same scene-depth capture contract: six
90° float32 views from the sensor pose, sampled into an angular `R32F` range
texture. Face resolution follows the azimuth sample count (128 × 128 per face
at the defaults). Face view-Z is converted to radial meters along each bin's
ray. Nearest sampling preserves misses and depth discontinuities; `Infinity`
means no return, over a 0.01–10,000 m range. Grid, overlays, helper objects,
transparent meshes and meshes with depth writing disabled are excluded.

The surface rule follows Spark's render-cube-depth example: source Gaussian
opacity must exceed 0.1; surviving Gaussians have opaque two-sigma footprints,
with no added screen-space blur. Ordinary opaque meshes contribute their own
depth and occlude Gaussians (and vice versa). This is an approximate Gaussian
surface, rather than accumulated-opacity depth or a physical LiDAR simulation.

Spark uses its public custom-shader API and borrowed source textures. WebGPU
uses a separate full-source store, so the sensor does not inherit the editor
camera's visible LOD selection. That independent store increases memory use;
its input buffers are retained until the cloud is removed. Captures that exceed
the device budget or have incomplete Gaussian output cannot produce partial hits.

The common owner captures at most 20 times per second, reads the float faces
back to the CPU, and reconstructs world-space instanced hit spheres with a
0.01 m radius and 50% opacity. One capture runs at a time, preserving its own pose
until the readback completes. Hits do not participate in picking, autofocus or
depth capture.
This CPU readback is deliberate and may limit performance on large scenes.

Configuration is exposed through GET/PATCH/DELETE
`/api/v1/projects/{project_id}/camera/lidar`, with the usual editor authorization
and project ETags on mutations. Existing projects start without a sensor.
Alembic migration `20261011_0012` adds its normalized singleton record. Deletion,
configuration changes, unmount and backend replacement release pass, texture,
compute, geometry and material resources, after pending GPU readbacks settle.
