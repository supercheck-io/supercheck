import { NextResponse } from "next/server";
import { z } from "zod";

import { confirmCode, getCallNumber, removeCallNumber, startVerification } from "@/lib/on-call/call-number";
import { readJsonBody } from "@/lib/setup/route-guard";

import { answer, self } from "./self";

const numberSchema = z.strictObject({ number: z.string().max(40) });
const codeSchema = z.strictObject({ code: z.string().regex(/^\s*(\d\s*){6}$/) });

export const GET = self(async (userId) => NextResponse.json(await getCallNumber(userId), { headers: { "Cache-Control": "no-store" } }));

/** Saves a number and calls it with a code. */
export const POST = self(async (userId, request) => {
  const read = await readJsonBody(request);
  if (read instanceof NextResponse) return read;
  const parsed = numberSchema.safeParse(read.body);
  return parsed.success ? answer(await startVerification(userId, parsed.data.number)) : NextResponse.json({ error: "Enter a phone number" }, { status: 400 });
});

/** The code from the call. */
export const PATCH = self(async (userId, request) => {
  const read = await readJsonBody(request);
  if (read instanceof NextResponse) return read;
  const parsed = codeSchema.safeParse(read.body);
  return parsed.success ? answer(await confirmCode(userId, parsed.data.code)) : NextResponse.json({ error: "Enter the six digits from the call" }, { status: 400 });
});

export const DELETE = self(async (userId) => {
  await removeCallNumber(userId);
  return answer({ ok: true });
});
