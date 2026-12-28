import * as web from "../../../app/src/lib/command-center/format";
import * as server from "../../../app/src/lib/command-center/top-line";
import * as phone from "@/lib/top-line";
import { input } from "@/tests/top-lines";

const NOW = new Date(2026, 5, 15, 12, 0).getTime();
const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

it("writes every moment in the web's words", () => {
  const offsets = [0, 1, 29, 30, 59, 60, 90, 3599, 3600, 7200, 47 * 3600, 48 * 3600, 5 * 86_400, 6 * 86_400, 40 * 86_400];
  for (const offset of offsets.flatMap((value) => [value, -value])) {
    for (const as of ["ago", "for", "in", "clock"] as const) {
      expect(phone.moment({ at: at(offset), as }, NOW)).toBe(web.moment({ at: at(offset), as }, NOW));
    }
  }
  const words = ["until ", { at: at(3600), as: "clock" }, "."] as server.Words;
  expect(phone.sentence(words, NOW)).toBe(web.sentence(words, NOW));
});

it("says what the web says when the screen has to decide itself", () => {
  expect(phone.NOT_LIVE_AFTER_MS).toBe(server.NOT_LIVE_AFTER_MS);
  expect(phone.notLiveLine(at(-200))).toEqual(server.notLiveLine(at(-200)));
  expect(phone.updatingLine(at(-200))).toEqual(server.updatingLine(at(-200)));
  expect(phone.noOnCallLine).toEqual(server.topLine(input({ waiting: "failed" })));
});
