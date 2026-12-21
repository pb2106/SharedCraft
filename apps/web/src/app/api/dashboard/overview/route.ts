import { handleDashboardOverview } from "@/lib/dashboard";

export async function GET(req: Request): Promise<Response> {
  return handleDashboardOverview(req);
}
