import { handleDriveOAuthCallback } from "@/lib/coordinator";

export async function GET(req: Request): Promise<Response> {
  return handleDriveOAuthCallback(req);
}
