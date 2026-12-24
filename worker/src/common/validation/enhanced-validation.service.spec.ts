import { EnhancedValidationService } from './enhanced-validation.service';

describe('EnhancedValidationService URL validation', () => {
  const service = new EnhancedValidationService();

  it.each([
    'http://[::ffff:172.18.0.5]:3000/api/health',
    'http://[::ffff:ac12:5]:3000/api/health',
  ])('rejects the reported IPv4-mapped IPv6 bypass: %s', (url) => {
    expect(service.validateAndSanitizeUrl(url)).toMatchObject({
      valid: false,
    });
  });

  it('keeps the case of the path and query (servers may treat them case-sensitively)', () => {
    expect(
      service.validateAndSanitizeUrl(
        '  https://Api.Example.com/v1/Rates?from=Hamburg&sig=AbC  ',
      ),
    ).toEqual({
      valid: true,
      sanitized: 'https://Api.Example.com/v1/Rates?from=Hamburg&sig=AbC',
    });
  });

  it('still rejects an uppercase private host', () => {
    expect(
      service.validateAndSanitizeUrl('http://LOCALHOST:3000/Admin'),
    ).toMatchObject({ valid: false });
    // URL parsing keeps host case for non-special schemes.
    expect(
      service.validateAndSanitizeUrl('custom://LOCALHOST/x', {
        allowedProtocols: ['custom:'],
      }),
    ).toMatchObject({ valid: false });
  });

  // The app saves these, so refusing them at check time made the monitor permanently down.
  it.each([
    'https://example.com/compare/v1...v2',
    'https://api.example.com/q?filter=metadata:prod',
    'https://api.example.com/q?next=data:text/plain,file:x,ftp:y,javascript:z',
    'https://example.com/a@b/c@d',
    'https://localhost.example.com/',
  ])('accepts the public URL %s', (url) => {
    expect(service.validateAndSanitizeUrl(url)).toEqual({
      valid: true,
      sanitized: url,
    });
  });

  it.each([
    'http://localhost/',
    'http://localhost./',
    'http://127.0.0.1/',
    'http://127.1/',
    'http://2130706433/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
    'http://172.31.0.1/',
    'http://192.168.0.1/',
    'http://100.64.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'http://[fd00:ec2::254]/',
    'http://[fe80::1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://metadata.google.internal/',
    'http://metadata.azure.internal./',
    'ftp://example.com/',
    'file:///etc/passwd',
    'gopher://example.com/',
    'data:text/plain,hi',
    'javascript:alert(1)',
  ])('still rejects %s', (url) => {
    expect(service.validateAndSanitizeUrl(url)).toMatchObject({
      valid: false,
    });
  });

  it('preserves the explicit internal-target opt-in', () => {
    expect(
      service.validateAndSanitizeUrl(
        'http://[::ffff:172.18.0.5]:3000/api/health',
        { allowInternalTargets: true },
      ),
    ).toMatchObject({ valid: true });
  });
});

describe('EnhancedValidationService configuration', () => {
  const service = new EnhancedValidationService();

  // The app saves these as the defaults (2xx, GET), and the check reads them that way.
  it.each([
    [{ expectedStatusCodes: '' }],
    [{ expectedStatusCodes: '  ' }],
    [{ expectedStatusCodes: null }],
    [{ method: null }],
    [{ method: '' }],
    [{ method: 'post' }],
    [{ expectedStatusCodes: '2XX' }],
    [{ expectedStatusCodes: '200, 3Xx' }],
  ])('accepts %j as the check would run it', (config) => {
    expect(service.validateConfiguration(config)).toEqual({ valid: true });
  });

  it.each([
    [{ expectedStatusCodes: 'abc' }],
    [{ method: 'TRACE' }],
    [{ method: 5 }],
  ])('still rejects %j', (config) => {
    expect(service.validateConfiguration(config)).toMatchObject({
      valid: false,
    });
  });
});
