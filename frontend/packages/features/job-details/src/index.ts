import type { FeatureSlots } from "@camera-path/slots";
import { ProjectJobs } from "./ui/project-jobs";
import { JobDetailsPage } from "./ui/job-details-page";

export const slots = {
  jobs: { details: [JobDetailsPage] },
  project: { headerStatus: [ProjectJobs] },
} as const satisfies FeatureSlots;
