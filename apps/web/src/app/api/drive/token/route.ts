import { handleDriveToken } from "@/lib/coordinator";

export async function POST(req: Request): Promise<Response> {
  return handleDriveToken(req);
}
