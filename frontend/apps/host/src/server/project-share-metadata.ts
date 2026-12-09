import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ProjectMetadata } from "@camera-path/types/api";

export async function generateProjectMetadata({
  params,
}: {
  params: Promise<{ projectId: string }>;
}): Promise<Metadata> {
  const { projectId } = await params;
  const resource = `/api/v1/projects/${encodeURIComponent(projectId)}`;
  try {
    const backend =
      process.env.CAMERA_PATH_BACKEND_URL ?? "http://127.0.0.1:8000";
    const response = await fetch(new URL(resource, backend), {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return {};

    const project: ProjectMetadata = await response.json();
    if (!project.cover_version) return {};
    const host = (await headers()).get("host");
    if (!host || !/^[a-z0-9.-]+(?::[0-9]+)?$/i.test(host)) return {};
    const image = new URL(
      `${resource}/cover/${encodeURIComponent(project.cover_version)}`,
      `https://${host}`,
    );
    return {
      title: project.name,
      openGraph: {
        title: project.name,
        images: [{ url: image, type: "image/jpeg", alt: project.name }],
      },
    };
  } catch {
    return {};
  }
}
