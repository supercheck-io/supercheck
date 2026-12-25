import { MAX_RUN_JSON_VALUES, parseRunJson } from './run-json';

const parse = (text: string) => parseRunJson(Buffer.from(text));

describe('parseRunJson', () => {
  it.each(['{},', '[],', '1,', '"a",'])(
    'refuses a file with too many entries like %s',
    (entry) => {
      expect(() =>
        parse(`[${entry.repeat(MAX_RUN_JSON_VALUES + 1)}0]`),
      ).toThrow('too many entries');
    },
  );

  it('reads long text, whatever is in it', () => {
    const log = `{"a":[1,2]} \\ " ü ${'[{,'.repeat(MAX_RUN_JSON_VALUES)}`;
    const report = { stdout: [{ text: log }], after: [1, { ok: true }] };
    expect(parse(JSON.stringify(report))).toEqual(report);
  });

  it('refuses entries that follow text ending in a backslash', () => {
    expect(() =>
      parse(`["\\\\",${'{},'.repeat(MAX_RUN_JSON_VALUES + 1)}0]`),
    ).toThrow('too many entries');
  });

  it('still reports broken JSON', () => {
    expect(() => parse('{"a":')).toThrow(SyntaxError);
  });
});
