import { Logger } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { S3Service } from '../../execution/services/s3.service';
import { ReportUploadService } from './report-upload.service';
import {
  buildHtmlReportFromBlob,
  ReportTooLargeError,
} from '../utils/trusted-report';

jest.mock('../utils/trusted-report', () => ({
  buildHtmlReportFromBlob: jest.fn(),
  ReportTooLargeError: class ReportTooLargeError extends Error {},
}));
const buildReport = jest.mocked(buildHtmlReportFromBlob);

describe('ReportUploadService', () => {
  const temporaryDirectories: string[] = [];

  /** Makes the trusted build return a directory holding the given files. */
  async function trustedReport(files: Record<string, string>) {
    const dir = await createRunDirectory();
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), content);
    }
    const cleanup = jest.fn().mockResolvedValue(undefined);
    buildReport.mockResolvedValue({ dir, cleanup });
    return { dir, cleanup };
  }

  beforeEach(() => buildReport.mockReset());

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories
        .splice(0)
        .map((directory) => fs.rm(directory, { recursive: true, force: true })),
    );
  });

  async function createRunDirectory() {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'report-upload-'),
    );
    temporaryDirectories.push(directory);
    return directory;
  }

  function createS3ServiceMock() {
    return {
      getBucketForEntityType: jest
        .fn()
        .mockReturnValue('playwright-job-artifacts'),
      getBaseUrlForEntity: jest
        .fn()
        .mockReturnValue(
          'https://storage.example/playwright-job-artifacts/execution-123/report',
        ),
      uploadDirectory: jest.fn(),
    } as unknown as jest.Mocked<S3Service>;
  }

  it('returns the storage upload error when an HTML report exists but upload fails', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    await trustedReport({ 'index.html': '<html></html>' });
    s3Service.uploadDirectory.mockRejectedValue(new Error('Access Denied'));

    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });

    expect(result).toEqual({
      success: false,
      reportUrl: null,
      error: 'Report upload failed',
    });
  });

  it('uploads the trusted build output, never a directory the container wrote', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    for (const directory of ['html', 'blob', 'pw-report']) {
      await fs.mkdir(path.join(runDir, directory));
      await fs.writeFile(
        path.join(runDir, directory, 'index.html'),
        `<html>${directory}</html>`,
      );
    }
    const trusted = await trustedReport({ 'index.html': '<html>ok</html>' });

    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });

    expect(result.success).toBe(true);
    expect(buildReport).toHaveBeenCalledWith(path.join(runDir, 'blob'));
    expect(s3Service.uploadDirectory).toHaveBeenCalledTimes(1);
    expect(s3Service.uploadDirectory.mock.calls[0][0]).toBe(trusted.dir);
    expect(trusted.cleanup).toHaveBeenCalledTimes(1);
  });

  it('uploads nothing when the trusted build fails, even if the container wrote an HTML report', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    await fs.mkdir(path.join(runDir, 'html'));
    await fs.writeFile(
      path.join(runDir, 'html', 'index.html'),
      '<script>x</script>',
    );
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    buildReport.mockRejectedValue(
      new Error('No metadata event found in SECRET-VALUE.zip'),
    );

    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });

    expect(result).toEqual({
      success: false,
      reportUrl: null,
      error: 'Report build failed',
    });
    expect(s3Service.uploadDirectory).not.toHaveBeenCalled();
    // The merge message can echo a container file name, so only the error class is logged.
    expect(logged.mock.calls.flat().join(' ')).not.toContain('SECRET-VALUE');
    logged.mockRestore();
  });

  it('tells the user when the blob is over the size caps', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    buildReport.mockRejectedValue(new ReportTooLargeError());

    const result = await service.uploadReport({
      runDir: await createRunDirectory(),
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });

    expect(result).toEqual({
      success: false,
      reportUrl: null,
      error: 'Report too large to build',
    });
    expect(s3Service.uploadDirectory).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('neither logs nor returns the message of a failed upload, which can name a path', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    await trustedReport({ 'index.html': '<html></html>' });
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    s3Service.uploadDirectory.mockRejectedValue(
      new Error('ENOENT: no such file SECRET-VALUE.png'),
    );
    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });
    expect(JSON.stringify(result)).not.toContain('SECRET-VALUE');
    expect(logged.mock.calls.flat().join(' ')).not.toContain('SECRET-VALUE');
    logged.mockRestore();
  });

  it('does not substitute arbitrary extracted HTML when the run wrote no blob report', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    const directory = path.join(runDir, 'nested', 'attachment');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, 'index.html'),
      '<html>attachment</html>',
    );
    buildReport.mockResolvedValue(null);

    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
    });

    expect(result).toEqual({
      success: false,
      reportUrl: null,
      error: 'Report not found',
    });
    expect(s3Service.uploadDirectory).not.toHaveBeenCalled();
  });

  it('scrubs secret values and their encoded forms from text reports before upload', async () => {
    const s3Service = createS3ServiceMock();
    const service = new ReportUploadService(s3Service);
    const runDir = await createRunDirectory();
    const secret = 'hunter2-secret/value';
    await trustedReport({
      'index.html': `<p>${secret}</p>${Buffer.from(secret).toString('base64')} ${encodeURIComponent(secret)} short:abc`,
      'data/r.json': JSON.stringify({ v: secret }),
    });
    s3Service.uploadDirectory.mockImplementation(async (dir: string) => {
      const html = await fs.readFile(path.join(dir, 'index.html'), 'utf8');
      const json = await fs.readFile(path.join(dir, 'data', 'r.json'), 'utf8');
      expect(html + json).not.toContain(secret);
      expect(html).not.toContain(Buffer.from(secret).toString('base64'));
      expect(html).not.toContain(encodeURIComponent(secret));
      expect(html).toContain('short:abc');
      return [];
    });

    const result = await service.uploadReport({
      runDir,
      testId: 'test-12345678',
      executionId: 'execution-123',
      s3ReportKeyPrefix: 'execution-123/report',
      entityType: 'job',
      secrets: { TOKEN: secret, TINY: 'abc' },
    });

    expect(result.success).toBe(true);
    expect(s3Service.uploadDirectory).toHaveBeenCalledTimes(1);
  });
});
