import {
  MAX_RUN_JSON_DEPTH,
  MAX_RUN_JSON_VALUES,
  parseRunJson,
} from './run-json';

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

  it('takes a lower limit for a file that is always small', () => {
    expect(parseRunJson(Buffer.from('[1,2,3]'), 4)).toEqual([1, 2, 3]);
    expect(() => parseRunJson(Buffer.from('[1,2,3]'), 3)).toThrow(
      'too many entries',
    );
  });

  it('counts a number with an exponent as many entries, because the database writes out its zeros', () => {
    expect(() => parseRunJson(Buffer.from('[1e308,5E-324]'), 20)).toThrow(
      'too many entries',
    );
    expect(parseRunJson(Buffer.from('[true,false,"1e308"]'), 5)).toHaveLength(
      3,
    );
  });

  it('refuses JSON nested so deep that reading or saving it fails', () => {
    const nest = (depth: number) =>
      `${'{"a":['.repeat(depth / 2)}"]}"${']}'.repeat(depth / 2)}`;
    expect(() => parse(nest(MAX_RUN_JSON_DEPTH + 2))).toThrow(
      'nested too deep',
    );
    expect(parse(nest(MAX_RUN_JSON_DEPTH))).toBeDefined();
    expect(parse(`[${'[1],'.repeat(5_000)}0]`)).toHaveLength(5_001);
  });

  it('still reports broken JSON', () => {
    expect(() => parse('{"a":')).toThrow(SyntaxError);
  });
});
