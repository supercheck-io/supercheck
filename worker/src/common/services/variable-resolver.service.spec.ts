import {
  decryptValue,
  VariableResolverService,
} from './variable-resolver.service';
import { encryptSecret } from '../security/secret-crypto';
import type { DbService } from '../../db/db.service';

describe('VariableResolverService', () => {
  it('fails execution when project variables cannot be loaded', async () => {
    const dbService = {
      getProjectVariables: jest.fn().mockRejectedValue(new Error('offline')),
    } as unknown as DbService;
    const service = new VariableResolverService(dbService);

    await expect(
      service.resolveProjectVariables('project-1'),
    ).rejects.toMatchObject({
      message: 'Failed to securely resolve project variables',
      cause: new Error('offline'),
    });
  });

  it('does not silently omit a secret that cannot be decrypted', async () => {
    const dbService = {
      getProjectVariables: jest.fn().mockResolvedValue([
        {
          key: 'API_TOKEN',
          type: 'secret',
          isSecret: true,
          encryptedValue: 'invalid-envelope',
          value: '',
        },
      ]),
    } as unknown as DbService;
    const service = new VariableResolverService(dbService);

    await expect(service.resolveProjectVariables('project-1')).rejects.toThrow(
      'Failed to securely resolve project variables',
    );
  });

  describe('used-secret filtering', () => {
    const rows = [
      {
        key: 'BROKEN_SECRET',
        type: 'secret',
        isSecret: true,
        encryptedValue: 'invalid-envelope',
        value: '',
      },
      { key: 'PLAIN_VAR', type: 'variable', isSecret: false, value: 'v' },
    ];
    const make = () =>
      new VariableResolverService({
        getProjectVariables: jest.fn().mockResolvedValue(rows),
      } as unknown as DbService);

    it('ignores an undecryptable secret the scripts do not use', async () => {
      const result = await make().resolveProjectVariables('p1', [
        "getSecret('OTHER_SECRET')",
      ]);
      expect(result.secrets).toEqual({});
      expect(result.variables).toEqual({ PLAIN_VAR: 'v' });
    });

    it('fails with a safe message naming a used secret that cannot be decrypted', async () => {
      await expect(
        make().resolveProjectVariables('p1', ["getSecret('BROKEN_SECRET')"]),
      ).rejects.toThrow("secret 'BROKEN_SECRET' could not be decrypted");
    });
  });

  it('reads a secret the app saved with the project id in capitals, and only for that project', () => {
    const saved = '93CE4A2E-7846-5B60-B753-1AB3563F0FCE';
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      SECRET_ENCRYPTION_KEY: 'a'.repeat(64),
    });
    const envelope = encryptSecret('secret', { context: saved });
    const value = `enc:v1:${Buffer.from(JSON.stringify(envelope)).toString('base64')}`;

    expect(decryptValue(value, saved.toLowerCase())).toBe('secret');
    expect(() =>
      decryptValue(value, '11111111-7846-5b60-b753-1ab3563f0fce'),
    ).toThrow();
    env.restore();
  });
});
