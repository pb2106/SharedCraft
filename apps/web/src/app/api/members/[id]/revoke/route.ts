import { handleRevokeMember } from "@/lib/coordinator";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const { id } = await params;
  return handleRevokeMember(req, id);
}
