import { accounts, asResponse } from "@/accounts/web";

export const runtime = "nodejs";

/** Creates the account. The passcode is hashed inside this call and is never logged or returned. */
export async function POST(req: Request) {
  try {
    const b = (await req.json()) as { token?: string; code?: string; name?: string; passcode?: string; dailyCapUsd?: number };
    const { telegramCode } = await accounts().register({
      token: b.token ?? "",
      code: b.code ?? "",
      name: b.name ?? "",
      passcode: b.passcode ?? "",
      dailyCapUsd: Number(b.dailyCapUsd),
    });
    const bot = process.env.TELEGRAM_BOT_USERNAME?.trim();
    return Response.json({
      ok: true,
      telegramLink: bot ? `https://t.me/${bot}?start=${telegramCode}` : undefined,
      telegramCode,
      agentPhone: process.env.TWILIO_PHONE_NUMBER?.trim(),
    });
  } catch (e) {
    return asResponse(e);
  }
}
