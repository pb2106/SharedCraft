import { handleRedeemTicket } from "@/lib/coordinator";

export async function POST(req: Request): Promise<Response> {
  return handleRedeemTicket(req);
}
