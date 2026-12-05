import { ApiError } from "@camera-path/api/client/orval-fetch";

export function jobDraftError(error: unknown): string | null {
  if (!error) return null;
  if (!(error instanceof Error)) return "Could not load the job draft.";
  if (!(error instanceof ApiError)) return error.message;
  const field = error.payload?.field_errors?.[0];
  if (field) return field.message;
  switch (error.payload?.code) {
    case "job_agent_unavailable":
      return "The job agent is unavailable. Check the backend's agent configuration.";
    case "job_agent_request_failed":
      return "The job agent could not complete the request. Try again.";
    case "job_draft_changed":
      return "The draft changed while the agent was responding. Review it and send again.";
    case "job_definition_locked":
      return "This job has already started. Create a new draft to change its passes.";
    case "job_not_found":
      return "Job draft not found.";
    case "job_has_no_passes":
      return "This job uses the previous job format.";
    default:
      return error.message;
  }
}
