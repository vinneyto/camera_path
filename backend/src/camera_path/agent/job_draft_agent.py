"""Build a proposal for a job draft without running its passes."""

import json
import logging

from openai import AsyncOpenAI, OpenAIError
from pydantic import ValidationError

from camera_path.services.job_pass_models import PASS_OUTPUTS, JobDefinition
from camera_path.services.library_metadata import LibraryError

logger = logging.getLogger(__name__)

INSTRUCTIONS = (
    "You edit a Camera Path job draft. Use only the supplied pass schemas and named outputs. "
    "A reference is a JSON object with a $ref string of the form <earlier-pass-id>.<output-name>. "
    "Use a direct asset or project ID only when the user supplied it or it exists in the draft. "
    "Preserve existing passes and IDs unless the user requests a change. "
    "Return a JSON object with answer (a brief message for the user) and definition "
    "(the complete updated definition, or null for an answer or clarification request). "
    "Describe only the draft change. The user starts the job separately."
)


class JobDraftAgent:
    def __init__(self, model: str, api_key: str | None):
        self.model = model
        self.api_key = api_key

    async def propose(self, definition: dict, history: list[dict], message: str) -> str:
        if not self.api_key:
            raise LibraryError("job_agent_unavailable", 503)
        schema = JobDefinition.model_json_schema(by_alias=True)
        for pass_type, outputs in PASS_OUTPUTS.items():
            for output in outputs.values():
                if output.schema.__name__ not in schema["$defs"]:
                    schema["$defs"][output.schema.__name__] = output.schema.model_json_schema()
            schema["$defs"][pass_type.__name__]["x-pass-outputs"] = {
                name: output.openapi("#/$defs/") for name, output in outputs.items()
            }
        context = {"job_definition": definition, "definition_schema": schema}
        try:
            async with AsyncOpenAI(api_key=self.api_key) as client:
                response = await client.responses.create(
                    model=self.model,
                    input=[
                        {"role": "developer", "content": INSTRUCTIONS},
                        {"role": "developer", "content": json.dumps(context)},
                        *history,
                        {"role": "user", "content": message},
                    ],
                    text={"format": {"type": "json_object"}},
                )
        except OpenAIError as error:
            logger.warning(
                "OpenAI job draft request failed: model=%s status=%s code=%s "
                "request_id=%s error=%s",
                self.model,
                getattr(error, "status_code", None),
                getattr(error, "code", None),
                getattr(error, "request_id", None),
                type(error).__name__,
            )
            raise LibraryError("job_agent_request_failed", 502) from error
        return response.output_text


def proposal_error(error: ValidationError) -> LibraryError:
    return LibraryError(
        "job_agent_invalid_proposal",
        422,
        [
            {
                "location": ["proposal", *item["loc"]],
                "message": item["msg"],
                "type": item["type"],
            }
            for item in error.errors()
        ],
    )
