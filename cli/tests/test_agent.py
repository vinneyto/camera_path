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
