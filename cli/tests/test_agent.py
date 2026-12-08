import json
from uuid import UUID

import httpx
import pytest

from camera_path_cli import agent

JOB_ID = UUID("12345678-1234-5678-9234-567812345678")
KEY = "cpkey_" + "a" * 43


@pytest.fixture
def config(tmp_path):
    key = tmp_path / "agent.key"
    key.write_text(KEY + "\n")
    key.chmod(0o600)
    config = tmp_path / "agent.toml"
    config.write_text(f'api_url = "https://api.example.test"\nkey_file = "{key}"\n')
    return config, key


@pytest.mark.parametrize(
    "command,method,path",
    [
        ("create", "POST", "/api/v1/jobs"),
        ("start", "POST", f"/api/v1/jobs/{JOB_ID}/start"),
        ("status", "GET", f"/api/v1/jobs/{JOB_ID}"),
    ],
)
def test_https_job_commands(monkeypatch, capsys, config, tmp_path, command, method, path):
    config_path, _ = config
    job = tmp_path / "job.json"
    job.write_text('{"name":"test job"}')
    target = str(job if command == "create" else JOB_ID)
    monkeypatch.setattr("sys.argv", ["camera-path-agent", command, target])
    client = httpx.Client

    def respond(request):
        assert str(request.url) == f"https://api.example.test{path}"
        assert request.method == method
        assert request.headers["authorization"] == f"Bearer {KEY}"
        if command == "create":
            assert json.loads(request.content) == {"name": "test job"}
        return httpx.Response(200, json={"id": str(JOB_ID)})

    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: client(**kwargs, transport=httpx.MockTransport(respond))
    )
    agent.run(config_path)
    output = capsys.readouterr()
    assert json.loads(output.out) == {"id": str(JOB_ID)}
    assert not output.err and KEY not in output.out


def test_cli_requires_a_private_key_file(monkeypatch, capsys, config):
    config_path, key_file = config
    key_file.chmod(0o644)
    monkeypatch.setattr("sys.argv", ["camera-path-agent", "status", str(JOB_ID)])
    with pytest.raises(SystemExit, match="1"):
        agent.run(config_path)
    output = capsys.readouterr()
    assert "private agent key file" in output.err
    assert KEY not in output.err and not output.out


def test_redirect_is_rejected_without_forwarding_key(monkeypatch, capsys, config):
    config_path, _ = config
    monkeypatch.setattr("sys.argv", ["camera-path-agent", "status", str(JOB_ID)])
    client = httpx.Client
    requests = []

    def respond(request):
        requests.append(request.url.host)
        return httpx.Response(307, headers={"location": "https://other.example.test/"})

    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: client(**kwargs, transport=httpx.MockTransport(respond))
    )
    with pytest.raises(SystemExit, match="1"):
        agent.run(config_path)
    assert requests == ["api.example.test"]
    assert "HTTP 307" in capsys.readouterr().err


def test_nonlocal_http_is_rejected(config):
    config_path, key_file = config
    config_path.write_text(f'api_url = "http://api.example.test"\nkey_file = "{key_file}"\n')
    with pytest.raises(ValueError, match="HTTPS"):
        agent._read_config(config_path)


@pytest.fixture
def mock_http(monkeypatch):
    client = httpx.Client

    def install(respond):
        monkeypatch.setattr(
            httpx,
            "Client",
            lambda **kwargs: client(**kwargs, transport=httpx.MockTransport(respond)),
        )

    return install


def test_scene_query_if_match_and_response_etag(mock_http, monkeypatch, capsys, config):
    config_path, _ = config
    monkeypatch.setattr(
        "sys.argv",
        [
            "camera-path-agent",
            "deleteScenePoint",
            "--project-id",
            "a-project",
            "--point-id",
            "a-point",
            "--if-match",
            "12",
            "--no-cascade",
            "--with-etag",
        ],
    )

    def respond(request):
        assert request.method == "DELETE"
        assert request.url.path == "/api/v1/projects/a-project/scene-points/a-point"
        assert request.url.params["cascade"] == "false"
        assert request.headers["if-match"] == '"12"'
        return httpx.Response(204, headers={"ETag": '"13"'})

    mock_http(respond)
    agent.run(config_path)
    assert json.loads(capsys.readouterr().out) == {"etag": '"13"', "data": None}


@pytest.mark.parametrize("value", ["..", "../auth", "%2f", "https://other.example.test"])
def test_api_operation_rejects_path_fragments(mock_http, monkeypatch, capsys, config, value):
    config_path, _ = config
    monkeypatch.setattr("sys.argv", ["camera-path-agent", "getProject", "--project-id", value])
    mock_http(lambda _: pytest.fail("Invalid path should not reach the backend"))
    with pytest.raises(SystemExit, match="1"):
        agent.run(config_path)
    assert "resource ID" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("operation", "path", "payload"),
    [
        ("streamJobStatus", "events", b'event: job-status\ndata: {"status":"draft"}\n\n'),
        ("getJobImage", "image", b"\x89PNG\r\n\x1a\n"),
    ],
)
def test_operation_streams_output_bytes(
    mock_http, monkeypatch, capsysbinary, config, operation, path, payload
):
    config_path, _ = config
    monkeypatch.setattr("sys.argv", ["camera-path-agent", operation, "--job-id", str(JOB_ID)])

    def respond(request):
        assert request.url.path == f"/api/v1/jobs/{JOB_ID}/{path}"
        return httpx.Response(200, content=payload)

    mock_http(respond)
    agent.run(config_path)
    assert capsysbinary.readouterr().out == payload


def test_external_upload_never_receives_the_api_key(
    mock_http, monkeypatch, capsys, config, tmp_path
):
    config_path, _ = config
    image = tmp_path / "image.png"
    image.write_bytes(b"test image")
    metadata = tmp_path / "upload.json"
    metadata.write_text('{"tags":["reference"]}')
    monkeypatch.setattr(
        "sys.argv",
        ["camera-path-agent", "uploadLibraryAsset", "--file", str(image), "--json", str(metadata)],
    )
    calls = []

    def respond(request):
        calls.append((request.url.host, request.url.path))
        if request.url.host == "storage.example.test":
            assert request.method == "PUT" and request.content == image.read_bytes()
            assert "authorization" not in request.headers
            return httpx.Response(204)
        assert request.headers["authorization"] == f"Bearer {KEY}"
        if request.url.path.endswith("/uploads"):
            assert json.loads(request.content) == {
                "name": "image.png",
                "format": "png",
                "size_bytes": len(b"test image"),
                "tags": ["reference"],
            }
            return httpx.Response(
                201, json={"id": "asset", "upload_url": "https://storage.example.test/image"}
            )
        return httpx.Response(200, json={"id": "asset", "status": "ready"})

    mock_http(respond)
    agent.run(config_path)
    assert calls == [
        ("api.example.test", "/api/v1/library/uploads"),
        ("storage.example.test", "/image"),
        ("api.example.test", "/api/v1/library/asset/complete"),
    ]
    assert json.loads(capsys.readouterr().out) == {"id": "asset", "status": "ready"}
