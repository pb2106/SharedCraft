import { handleDashboardLogin } from "@/lib/dashboard";

export async function POST(req: Request): Promise<Response> {
  return handleDashboardLogin(req);
}
