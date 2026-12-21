import { handleDriveOAuthStart } from "@/lib/coordinator";

export async function POST(req: Request): Promise<Response> {
  return handleDriveOAuthStart(req);
}
