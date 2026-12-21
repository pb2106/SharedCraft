import { handleStorageTransfer } from "@/lib/coordinator";

export async function POST(req: Request): Promise<Response> {
  return handleStorageTransfer(req);
}
