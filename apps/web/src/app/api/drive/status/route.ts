import { handleDriveStatus } from "@/lib/coordinator";

export async function GET(req: Request): Promise<Response> {
  return handleDriveStatus(req);
}
