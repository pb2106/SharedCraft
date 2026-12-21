import { handleReportProgress } from "@/lib/dashboard";

export async function POST(req: Request): Promise<Response> {
  return handleReportProgress(req);
}
