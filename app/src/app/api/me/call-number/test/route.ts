import { callToTest } from "@/lib/on-call/call-number";

import { answer, self } from "../self";

export const POST = self(async (userId) => answer(await callToTest(userId)));
