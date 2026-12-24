import { createVariableSchema, updateVariableSchema } from './variable';

describe('variable validation schema', () => {
  it('allows create without description', () => {
    const result = createVariableSchema.safeParse({
      key: 'API_KEY',
      value: 'secret-value',
      isSecret: true,
    });

    expect(result.success).toBe(true);
  });

  it('allows empty description on update payload omission pattern', () => {
    const result = updateVariableSchema.safeParse({
      key: 'BASE_URL',
      isSecret: false,
    });

    expect(result.success).toBe(true);
  });

  it('rejects reserved variable keys', () => {
    const result = createVariableSchema.safeParse({
      key: 'NODE_ENV',
      value: 'prod',
      isSecret: false,
    });

    expect(result.success).toBe(false);
  });
});

describe('length messages', () => {
  it('names the longest value that is accepted', () => {
    const value = (length: number) => createVariableSchema.safeParse({ key: 'BASE_URL', value: 'a'.repeat(length) });
    expect(value(10000).success).toBe(true);
    expect(value(10001).error?.issues[0].message).toBe('Value must be at most 10000 characters');
    expect(updateVariableSchema.safeParse({ value: 'a'.repeat(10001) }).error?.issues[0].message).toBe('Value must be at most 10000 characters');
  });
});
