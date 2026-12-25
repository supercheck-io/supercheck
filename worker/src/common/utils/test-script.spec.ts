import { decodeStoredTestScript, sanitizeTestScript } from './test-script';

describe('sanitizeTestScript', () => {
  it('strips sourceMappingURL comments and trailing binary bytes', () => {
    const source = [
      "import { test } from '@playwright/test';",
      "test('ok', async () => {});",
      '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXX0=',
      '\u0000\uFFFD\u0001binary-sourcemap',
    ].join('\n');

    expect(sanitizeTestScript(source)).toBe(
      "import { test } from '@playwright/test';\ntest('ok', async () => {});\n",
    );
  });

  it('stays fast on a long run of blanks or unfinished comments', () => {
    const start = performance.now();
    for (const text of [
      ' '.repeat(50_000),
      '\n'.repeat(50_000),
      '/*# sourceMappingURL='.repeat(50_000),
    ]) {
      expect(sanitizeTestScript(`${text}x`)).toBe(`${text}x\n`);
    }
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('removes source map comments in the middle of a script with the blank lines before them', () => {
    expect(
      sanitizeTestScript(
        'a;  \n\n \n//# sourceMappingURL=x\nb; /*# sourceMappingURL=y */ c;\t\r\n\n',
      ),
    ).toBe('a;\n\nb;  c;\n');
  });
});

describe('decodeStoredTestScript', () => {
  it('does not Base64-decode raw TypeScript', () => {
    const source =
      "import { test } from '@playwright/test';\ntest('ok', async () => {});\n";
    expect(decodeStoredTestScript(source)).toBe(source);
  });

  it('decodes genuine Base64 source', () => {
    const source = "import { test } from '@playwright/test';\n";
    const encoded = Buffer.from(source, 'utf8').toString('base64');
    expect(decodeStoredTestScript(encoded)).toBe(source);
  });
});
