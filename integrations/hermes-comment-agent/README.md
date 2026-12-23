# Camera Path comment proposal agent

Experimental, manually invoked `camerapath-comment` profile for the installed Hermes engine. It takes one saved message in one authorized thread, prepares a private unapplied candidate, and does not change the saved scene. It is not a gateway adapter, background worker, or Camera Path feature flag.

## Setup and manual invocation

Use a disposable Camera Path backend with local Library storage for write testing. Keep credentials and work files outside this checkout. Prerequisites: an installed Hermes source tree and its **active** Python environment (with Pillow, jsonschema, and PyYAML), frontend lockfile dependencies, Node 22+, and Playwright Chromium. Use an OpenAI-compatible endpoint that accepts images in tool messages and is authorized to receive the bound comment and its media. The launcher declares native vision in its private Hermes config so a custom model name does not silently lose inspection pixels.

```sh
# From the Camera Path repo root. Set these to the installed Hermes paths.
export PYTHONPATH="$HERMES_SOURCE"
# Managed installs: identify the active dependency environment and its
# install-state directory, not an old venv or the home of another profile.
# export HERMES_INSTALL_STATE_DIR="$HERMES_INSTALL_STATE"
(cd frontend && npm ci && npx --no-install playwright install chromium)

cd integrations/hermes-comment-agent
# Build once, as a non-root user on a machine configured for rootless Podman.
podman build --tag localhost/camerapath-sculta:0.4.6 .
SCULTA_IMAGE=$(podman image inspect --format '{{.Id}}' localhost/camerapath-sculta:0.4.6)
install -d -m 700 "$CP_PRIVATE_JOBS"

"$HERMES_PYTHON" launch.py \
  --api "$CP_API_ORIGIN" --api-key-file "$CP_AGENT_KEY_FILE" \
  --project "$CP_PROJECT" --thread "$CP_PIN" --message "$CP_MESSAGE" \
  --model-url "$MODEL_API_BASE" --model "$MODEL_NAME" --model-key-file "$MODEL_KEY_FILE" \
  --sculta-image "$SCULTA_IMAGE" --jobs-dir "$CP_PRIVATE_JOBS"
```

Use a local agent key explicitly authorized for the API, stored in a mode-0600 file. No model key is needed for an HTTP model on `127.0.0.1`. Optionally pass `--chromium /trusted/path/chromium` and `--asset-origin` for each approved foreign storage origin (storage requests do not forward the agent bearer). For an existing managed Hermes checkout, `pm.environments.project_python(Path(HERMES_SOURCE))` resolves the selected interpreter; use the corresponding install-state directory (`.../installs/<key>` for `.../installs/<key>/environments/<generation>/venv/bin/python`). No Hermes update/install is part of the one-shot launcher.

**How the manifest loads:** `launch.py` copies `profile.yaml` into a fresh `<job>/camerapath-comment/`, safely parses the YAML, selects the directory as `HERMES_HOME` before importing Hermes, disables tool search in its private `config.yaml`, registers only the manifest's functions, and calls the real `AIAgent.run_conversation`. It checks the advertised schema surface before allowing any turn. It does not install a named profile in the operator's ordinary Hermes home or alter another profile. The manifest's job binding is derived by the runner: current Camera Path has one canonical scene keyed by `project_id` (there is no separate scene resource); the returned thread pin and scene rows must agree with the requested scope. `message_version` fingerprints the selected authorized message including its edit timestamp and attachment descriptors, excluding expiring URLs.

**From Telegram:** after leaving a normal Camera Path comment, explicitly ask the existing operator conversation to run this documented one-shot command against the exact project, pin, and message, in preview mode. Provide identifiers or a link the operator can resolve using approved access; never paste credentials. The command produces a private job path and result; it doesn't attach a trigger, send Telegram messages itself, or grant the new profile's tools to that chat.

## Tool contract

| Tool | Inputs | Result |
| --- | --- | --- |
| `read_thread(media?, index?)` | No arguments for history through the bound message; `media="annotation"` for the bound screenshot, or `media="attachment", index=0` for an original | Thread data without storage leases; decoded image with its metadata for images; metadata only for PDF. Invalid index or no media is a tool error. |
| `read_scene()` | None | Bound scene inventory and anchored placement, with `source.glb` indicated for a readable anchored GLB. |
| `inspect_model(part_ids?)` | No arguments to list all mesh nodes; optionally request up to 12 `P…` labels from that same model | Node/mesh names and stable IDs, approximate bounding dimensions in model and placed coordinates, and a copy of the saved screenshot with part labels when possible. No project, placement, URL or file override. |
| `sculta(program)` | Model-authored Sculta DSL, at most 16 KiB, after `inspect_model` | Opaque job-local artifact ID and strict-export diagnostics. `load("source.glb")` imports exactly the inspected immutable bytes; the model cannot pick a host path or output destination. |
| `create_proposal(operations, summary)` | One `{"op":"update_model","object_id":"…","changes":{…}}`; changes can include `artifact_id`, `position`, `quaternion`, or `scale` | Stages a local draft only. Rejects foreign placements, external asset references, and a second draft in this job. |
| `render_scene(variant)` | `before` or `after`; After needs a draft | Camera Path WebGL viewport frame in the saved message's projection and view. PNG stays in the job; the model gets a bounded image result. |

Unknown arguments, mismatched IDs, unsupported content, worker failures and exhausted budgets fail closed. Sculta gets a read-only mount of the program and optional input, a bounded tmpfs, no network, no host environment/credentials in the container, and worker/job time and invocation caps. There is no fall back to unrestricted execution. The renderer mounts Camera Path's existing viewport with an isolated scene snapshot and staged assets; it is not the public Next editor route or the product's Apply flow. The initial renderer supports saved WebGL views up to 2048 pixels per axis and GLB, primitives, lights and PNG panoramas; unsupported scenes block preview. No claim is made for textured-source material fidelity through Sculta, animated assets, Gaussian scenes or WebGPU replay.

For geometry, read the comment and scene, call `inspect_model`, compare the owner's marks with the labeled bounds, then author DSL only if the intended feature can be identified. Inspection uses GLB `POSITION` accessor bounds and both the GLB and Camera Path transform hierarchies. It projects onto the screenshot camera without depth testing; stale screenshots, occlusion, or a single merged mesh can make labels ambiguous. It does not infer exact edges or turn glTF node names into Sculta selectors. With no usable saved screenshot it returns inventory only. Transform-only proposals still need neither geometry inspection nor Sculta.

## Reviewer runbook

1. Run `"$HERMES_PYTHON" -m unittest -q test_profile test_inspection` and `"$HERMES_PYTHON" verify_engine.py` from this directory. The engine smoke uses an offline model stub and stub Camera Path reads; it checks the exact six offered tools, rejects foreign scope and host shell, and verifies that the labeled frame reaches the model request without any writes. It is not a modeling or backend acceptance test.
2. In a disposable project place a recognizable closed GLB, attach a screenshot to a normal request about it (for example ask to soften clearly marked corners), and bind the actual message ID and pin. Run preview without the publication flag. Inspect `binding.json`, `advertised-tools.json`, `inspection.json`, `inspection.png`, `draft.json`, `before.png`, and `after.png`; compare the labels with the user's marks, and verify framing and the requested non-box edit. Independently reread the scene, source bytes, thread, and proposal (state `none`). The backend should record zero writes from the run.
3. For an explicitly authorized fixture write, repeat against your dedicated `http://127.0.0.1:<port>` fixture with `--publish-fixture`. This flag is chosen by the operator, not the model. The runner needs both confirmed frames. It rereads the project revision, thread/owner message and empty proposal, optionally creates one required immutable GLB dependency, writes with proposal revision `0`, GET-verifies the unapplied operations and then sends one attributed same-thread reply guarded by `If-Match`. No workflow status is changed. Independently compare saved scene, original GLB bytes, proposal and one `local_agent` reply.
4. Repeat on a second disposable project/pin, with a foreign message ID, an intervening owner edit, an existing proposal, and a dropped PUT or reply response. There is no write retry. A lost response or a conflict can leave an orphan test asset or a saved draft **without** a reply; inspect the job's intent/receipt files and server GETs, and do not rerun blindly. Existing APIs do not atomically fence owner-message revision on the proposal PUT: pre/post snapshots detect drift and suppress the reply, but an edit racing the PUT can leave an unapplied draft. This is one reason publication is loopback-only, not production-enabled. Proposal publication and reply are also separate API calls.

Treat private job data and Hermes transcripts as potentially containing user text and images. Retain them only as long as needed for this review. No live listener, queue, auto-reply, automatic Apply, or deployment is included.
