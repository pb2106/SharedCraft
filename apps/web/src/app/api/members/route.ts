import { handleCreateMember, handleListMembers } from "@/lib/coordinator";

export async function GET(req: Request): Promise<Response> {
  return handleListMembers(req);
}

export async function POST(req: Request): Promise<Response> {
  return handleCreateMember(req);
}
