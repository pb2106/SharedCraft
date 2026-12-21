import { MIN_APP_VERSION } from "@sharedcraft/shared";

export async function GET(): Promise<Response> {
  return Response.json({
    ok: true,
    minAppVersion: process.env.MIN_APP_VERSION?.trim() || MIN_APP_VERSION,
    time: new Date().toISOString(),
  });
}
