import { NextResponse } from "next/server";
import { z } from "zod";

import { getCallNumber, removeCallNumber, startVerification } from "@/lib/on-call/call-number";
import { readJsonBody } from "@/lib/setup/route-guard";

import { answer, self } from "./self";

const numberSchema = z.strictObject({ number: z.string().max(40) });

export const GET = self(async (userId) => NextResponse.json(await getCallNumber(userId), { headers: { "Cache-Control": "no-store" } }));

/** Saves a number and calls it. The answer has the key to press in that call. */
export const POST = self(async (userId, request) => {
  const read = await readJsonBody(request);
  if (read instanceof NextResponse) return read;
  const parsed = numberSchema.safeParse(read.body);
  return parsed.success ? answer(await startVerification(userId, parsed.data.number)) : NextResponse.json({ error: "Enter a phone number" }, { status: 400 });
});

export const DELETE = self(async (userId) => {
  await removeCallNumber(userId);
  return answer({ ok: true });
});
