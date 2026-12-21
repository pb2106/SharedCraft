import { handleRotateMemberToken } from "@/lib/dashboard";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const { id } = await params;
  return handleRotateMemberToken(req, id);
}
