import {
  handleCommit,
  handleHeartbeat,
  handleJoin,
  handleRelease,
  handleStatus,
} from "@/lib/coordinator";

interface RouteContext {
  params: Promise<{ action: string }>;
}

export async function GET(req: Request, { params }: RouteContext): Promise<Response> {
  const { action } = await params;
  if (action === "status") {
    return handleStatus(req);
  }
  return Response.json({ error: "Not found", code: "NOT_FOUND" }, { status: 404 });
}

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const { action } = await params;
  switch (action) {
    case "join":
      return handleJoin(req);
    case "heartbeat":
      return handleHeartbeat(req);
    case "commit":
      return handleCommit(req);
    case "release":
      return handleRelease(req);
    default:
      return Response.json({ error: "Not found", code: "NOT_FOUND" }, { status: 404 });
  }
}
