import { handleIssueTicket } from "@/lib/coordinator";

export async function POST(req: Request): Promise<Response> {
  return handleIssueTicket(req);
}
