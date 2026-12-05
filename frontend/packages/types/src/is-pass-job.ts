import type { Job, PassJob } from "./api";

export function isPassJob(job: Job | PassJob | undefined): job is PassJob {
  return job !== undefined && "definition" in job && "execution" in job;
}
