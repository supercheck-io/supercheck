import { toBars, toPath } from "@/components/history";

const bucket = (t: number, total: number, up: number, avgMs: number | null = 100) => ({ t, total, up, avgMs });

it("lets one failed check colour its bar, keeps gaps, and shows maintenance as planned", () => {
  const history = { from: 0, to: 40, maintenance: [{ start: 30, end: 35 }], buckets: [bucket(0, 5, 5), bucket(5, 5, 4), bucket(20, 2, 2), bucket(32, 3, 0), bucket(40, 1, 1)] };
  expect(toBars(history, 4)).toEqual(["down", "none", "up", "maintenance"]);
});

it("breaks the line where nothing was measured", () => {
  const path = toPath({ from: 0, to: 30, buckets: [bucket(0, 1, 1), bucket(10, 1, 1), bucket(20, 0, 0, null), bucket(30, 1, 1)] });
  expect(path.match(/M/g)).toHaveLength(2);
  expect(path.match(/L/g)).toHaveLength(1);
});
