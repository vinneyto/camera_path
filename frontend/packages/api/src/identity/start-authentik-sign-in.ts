import { orvalFetch } from "../client/orval-fetch";

export async function startAuthentikSignIn(
  returnPath: string,
): Promise<string> {
  const { data } = await orvalFetch<{ data: { authorize_url: string } }>(
    "/api/v1/auth/authentik/start",
    {
      method: "POST",
      body: JSON.stringify({ return_path: returnPath }),
      redirect: "error",
    },
  );
  return data.authorize_url;
}
