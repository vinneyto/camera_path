import { JobDetailsPage } from "@host/ui/job-details-page";
import { notFound } from "next/navigation";

export default async function JobPage({
  params,
}: {
  params: Promise<{ jobId: string }>;
}) {
  const { jobId } = await params;
  if (jobId === "new") notFound();
  return <JobDetailsPage jobId={jobId} />;
}
