import { handleRestoreVersion } from "@/lib/dashboard";

export async function POST(req: Request): Promise<Response> {
  return handleRestoreVersion(req);
}
