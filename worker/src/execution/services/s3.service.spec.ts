import { Logger } from '@nestjs/common';
import { MEMORY_LIMITS } from '../../common/constants/memory.constants';
import { S3Service } from './s3.service';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

describe('S3Service file variable handling', () => {
  function createService() {
    const configService = {
      get: jest.fn((_key: string, defaultValue?: unknown) => defaultValue),
    };

    return new S3Service(configService as never);
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('preserves legacy file variables with unknown sizes by enforcing the remaining budget at download time', async () => {
    const service = createService();
    const downloadSpy = jest
      .spyOn(service, 'downloadFileToBuffer')
      .mockResolvedValue(Buffer.from('legacy-data'));
    jest
      .spyOn(service, 'getBucketForEntityType')
      .mockReturnValue('project-data-files');

    const result = await service.prepareFileVariables({
      LEGACY_FILE: {
        storagePath: 'projects/project-123/variables/legacy.csv',
        fileName: 'legacy.csv',
        mimeType: 'text/csv',
        fileSize: null,
      },
    });

    expect(downloadSpy).toHaveBeenCalledWith(
      'projects/project-123/variables/legacy.csv',
      'project-data-files',
      MEMORY_LIMITS.MAX_TOTAL_FILE_VARIABLES_BYTES,
    );
    expect(result.filePaths.LEGACY_FILE).toBe('data/LEGACY_FILE/legacy.csv');
    expect(result.additionalFiles['data/LEGACY_FILE/legacy.csv']).toBe(
      `base64:${Buffer.from('legacy-data').toString('base64')}`,
    );
  });

  it('sanitizes the variable key used in the container path', async () => {
    const service = createService();
    jest
      .spyOn(service, 'downloadFileToBuffer')
      .mockResolvedValue(Buffer.from('x'));
    jest
      .spyOn(service, 'getBucketForEntityType')
      .mockReturnValue('project-data-files');

    const result = await service.prepareFileVariables({
      '../../etc': {
        storagePath: 'p/f.csv',
        fileName: 'f.csv',
        mimeType: 'text/csv',
        fileSize: 1,
      },
    });

    expect(Object.keys(result.additionalFiles)).toEqual([
      'data/.._.._etc/f.csv',
    ]);
  });

  it('rejects files whose known size already exceeds the remaining budget', async () => {
    const service = createService();
    const downloadSpy = jest.spyOn(service, 'downloadFileToBuffer');
    jest
      .spyOn(service, 'getBucketForEntityType')
      .mockReturnValue('project-data-files');

    await expect(
      service.prepareFileVariables({
        TOO_BIG: {
          storagePath: 'projects/project-123/variables/big.csv',
          fileName: 'big.csv',
          mimeType: 'text/csv',
          fileSize: MEMORY_LIMITS.MAX_TOTAL_FILE_VARIABLES_BYTES + 1,
        },
      }),
    ).rejects.toThrow('exceeds the 50 MB per-run limit');

    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('uploads cloud directories without requiring bucket list or create permissions', async () => {
    const service = createService();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-service-'));
    const sdkClient = {
      send: jest.fn().mockRejectedValue(new Error('Access Denied')),
    };

    (service as unknown as { s3Client: { send: jest.Mock } }).s3Client =
      sdkClient;

    jest
      .spyOn(service, 'uploadFile')
      .mockImplementation(async (_localFilePath, s3Key) => s3Key);

    await fs.writeFile(path.join(tempDir, 'index.html'), '<html></html>');

    const uploadedKeys = await service.uploadDirectory(
      tempDir,
      'execution-123/report',
      'playwright-job-artifacts',
      'execution-123',
      'job',
    );

    expect(uploadedKeys).toEqual(['execution-123/report/index.html']);
    expect(sdkClient.send).not.toHaveBeenCalled();
  });

  it.each([
    ['index.html', false],
    ['data/index.html', true],
    ['data/a.png', true],
  ])('when only %s fails to upload, succeeds: %s', async (lost, succeeds) => {
    const service = createService();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 's3-service-'));
    await fs.mkdir(path.join(tempDir, 'data'));
    for (const file of ['index.html', 'data/index.html', 'data/a.png'])
      await fs.writeFile(path.join(tempDir, file), 'x');
    jest
      .spyOn(service, 'uploadFile')
      .mockImplementation(async (_localFilePath, s3Key) => {
        if (s3Key === `run/report/${lost}`) throw new Error('storage busy');
        return s3Key;
      });
    const upload = service.uploadDirectory(tempDir, 'run/report', 'bucket');
    if (succeeds) await expect(upload).resolves.toHaveLength(2);
    else await expect(upload).rejects.toThrow('index.html failed to upload');
    await fs.rm(tempDir, { recursive: true, force: true });
  });
});

describe('S3Service first-boot bucket creation', () => {
  function create(send: jest.Mock) {
    const service = new S3Service({
      get: jest.fn((_key: string, defaultValue?: unknown) => defaultValue),
    } as never);
    (service as unknown as { s3Client: unknown }).s3Client = { send };
    (service as unknown as { isSelfHosted: boolean }).isSelfHosted = true;
    return service;
  }

  it('creates a missing bucket without retrying or logging errors', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NoSuchBucket' }),
      )
      .mockResolvedValueOnce({});
    const service = create(send);
    const logger = (service as unknown as { logger: Logger }).logger;
    const error = jest.spyOn(logger, 'error').mockImplementation();
    const warn = jest.spyOn(logger, 'warn').mockImplementation();
    jest.spyOn(logger, 'log').mockImplementation();

    await service.ensureBucketExists('new-bucket');

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].constructor.name).toBe('CreateBucketCommand');
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([['NotFound', { name: 'NotFound' }]])(
    'treats %s as a missing bucket',
    async (_label, shape) => {
      const send = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('missing'), shape))
        .mockResolvedValueOnce({});
      const service = create(send);
      const logger = (service as unknown as { logger: Logger }).logger;
      const error = jest.spyOn(logger, 'error').mockImplementation();
      const warn = jest.spyOn(logger, 'warn').mockImplementation();
      jest.spyOn(logger, 'log').mockImplementation();

      await service.ensureBucketExists('new-bucket');

      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1][0].constructor.name).toBe(
        'CreateBucketCommand',
      );
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('does not treat a bare 404 (proxy or path-style) as a missing bucket', async () => {
    const send = jest.fn().mockRejectedValue(
      Object.assign(new Error('404'), {
        name: 'UnknownError',
        $metadata: { httpStatusCode: 404 },
      }),
    );
    const service = create(send);
    const logger = (service as unknown as { logger: Logger }).logger;
    jest.spyOn(logger, 'error').mockImplementation();
    jest.spyOn(logger, 'warn').mockImplementation();

    await service.ensureBucketExists('b');

    expect(send).toHaveBeenCalledTimes(3);
  });

  it('still retries and logs real errors at error level', async () => {
    const send = jest.fn().mockRejectedValue(new Error('connection reset'));
    const service = create(send);
    const logger = (service as unknown as { logger: Logger }).logger;
    const error = jest.spyOn(logger, 'error').mockImplementation();
    jest.spyOn(logger, 'warn').mockImplementation();

    await service.ensureBucketExists('b');

    expect(send).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalled();
  });
});
