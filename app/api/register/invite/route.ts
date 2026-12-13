import { accounts, asResponse } from "@/accounts/web";

export const runtime = "nodejs";

/** Says which phone the invite is for, masked. */
export async function GET(req: Request) {
  try {
    return Response.json(await accounts().describeInvite(new URL(req.url).searchParams.get("token") ?? ""));
  } catch (e) {
    return asResponse(e);
  }
}
