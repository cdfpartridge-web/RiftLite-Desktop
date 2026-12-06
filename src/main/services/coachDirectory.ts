import { coachDirectoryResponse, type CoachDirectory } from "../../shared/coachDirectory.js";

export const LOCAL_COACHES_URL = "http://127.0.0.1:3195/api/coaches";
const PUBLIC_COACHES_URL = "https://www.riftlite.com/api/coaches";

export async function readCoachDirectory(local: boolean, request = fetch): Promise<CoachDirectory> {
  const response = await request(local ? LOCAL_COACHES_URL : PUBLIC_COACHES_URL, {
    headers: { Accept: "application/json" }, cache: "no-store", redirect: "error", credentials: "omit",
    signal: AbortSignal.timeout(6_000)
  });
  if (!response.ok) throw new Error("The coach directory is unavailable.");
  return coachDirectoryResponse.parse(await response.json());
}
