import { handleGetSettings, handleUpdateSettings } from "@/lib/dashboard";

export async function GET(req: Request): Promise<Response> {
  return handleGetSettings(req);
}

export async function PUT(req: Request): Promise<Response> {
  return handleUpdateSettings(req);
}
