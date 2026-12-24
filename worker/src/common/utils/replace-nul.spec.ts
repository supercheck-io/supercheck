import { replaceNul } from './replace-nul';

describe('replaceNul', () => {
  it('replaces NUL characters in nested strings and keys and leaves other values alone', () => {
    const at = new Date(0);
    expect(
      replaceNul({
        errorMessage: 'bad \u0000 byte',
        nested: { 'k\u0000': ['a\u0000', 1, null, true] },
        at,
        missing: undefined,
      }),
    ).toEqual({
      errorMessage: 'bad \uFFFD byte',
      nested: { 'k\uFFFD': ['a\uFFFD', 1, null, true] },
      at,
      missing: undefined,
    });
  });
});
