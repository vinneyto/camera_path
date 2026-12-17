"""The agent catalogue must not silently expose unknown authorization policies."""

import runpy

import pytest
from conftest import ROOT


@pytest.mark.parametrize(
    "operation",
    [
        {"x-camera-path-auth": "some-future-policy"},
        {"x-camera-path-auth": "approved-local-agent"},
        {"security": [{"HTTPBearer": []}]},
        {
            "security": [{"OtherBearer": []}],
            "responses": {
                "401": {"description": "Valid editor session or agent API key required."},
            },
        },
        {
            "security": [{"HTTPBearer": []}],
            "responses": {
                "401": {
                    "description": (
                        "Valid editor session or operator-approved local agent API key required."
                    )
                },
            },
        },
    ],
)
def test_agent_catalogue_rejects_unrecognized_auth(operation):
    classify = runpy.run_path(str(ROOT / "cli/generate_agent_operations.py"))["operation_auth"]
    with pytest.raises(ValueError, match="Unrecognized authentication for exampleOperation"):
        classify({"operationId": "exampleOperation", "responses": {}, **operation})
