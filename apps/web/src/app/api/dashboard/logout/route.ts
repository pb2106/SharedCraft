import { handleDashboardLogout } from "@/lib/dashboard";

export async function POST(req: Request): Promise<Response> {
  return handleDashboardLogout(req);
}
