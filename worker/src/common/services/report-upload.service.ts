/**
 * Report Upload Service
 * Handles the uploading of Playwright test reports to S3
 * Eliminates code duplication across execution and monitor services
 */

import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { existsSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { S3Service } from '../../execution/services/s3.service';
import { scrubSecretsFromReportDir } from '../utils/secret-stream';
import {
  buildHtmlReportFromBlob,
  ReportTooLargeError,
  type TrustedReport,
} from '../utils/trusted-report';

export interface ReportUploadResult {
  success: boolean;
  reportUrl: string | null;
  error?: string;
}

export interface ReportUploadOptions {
  runDir: string;
  testId: string;
  executionId: string;
  s3ReportKeyPrefix: string;
  entityType: 'test' | 'job' | 'monitor';
  processReportFiles?: boolean;
  /** Secret values to scrub from text-like report files before upload. */
  secrets?: Record<string, string>;
}

// Test code controls file names, so an error message can carry a secret: log only its class and code.
function safeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}

/**
 * Service responsible for uploading Playwright HTML reports to S3
 * Handles generated report processing, uploading, and cleanup
 */
@Injectable()
export class ReportUploadService {
  private readonly logger = new Logger(ReportUploadService.name);

  constructor(
    @Inject(forwardRef(() => S3Service))
    private readonly s3Service: S3Service,
  ) {}

  /**
   * Upload a Playwright report to S3
   * Builds the HTML report from the run's blob report with the worker's own Playwright and
   * uploads that. The test container never supplies any served HTML or script.
   *
   * @param options Report upload configuration
   * @returns Upload result with S3 URL or error
   */
  async uploadReport(
    options: ReportUploadOptions,
  ): Promise<ReportUploadResult> {
    const { runDir, testId, entityType } = options;
    const testBucket = this.s3Service.getBucketForEntityType(entityType);
    // The container writes only a blob report (data and attachments). The HTML report and trace
    // viewer are rebuilt here, so nothing the test wrote is ever served as report HTML.
    let report: TrustedReport | null;
    try {
      report = await buildHtmlReportFromBlob(path.join(runDir, 'blob'));
    } catch (error) {
      // Fail closed: never upload HTML the container wrote. Log only the error class: the merge
      // message can echo a file name from the test container, which may carry a secret value.
      this.logger.error(
        `HTML report build failed for test ${testId}: ${safeError(error)}`,
      );
      return {
        success: false,
        reportUrl: null,
        error:
          error instanceof ReportTooLargeError
            ? 'Report too large to build'
            : 'Report build failed',
      };
    }
    if (!report) {
      this.logger.warn(`No blob report found for test ${testId}`);
      return { success: false, reportUrl: null, error: 'Report not found' };
    }
    try {
      return await this._scrubAndUpload(report.dir, options, testBucket);
    } finally {
      await report.cleanup();
    }
  }

  private async _scrubAndUpload(
    reportDir: string,
    options: ReportUploadOptions,
    testBucket: string,
  ): Promise<ReportUploadResult> {
    const {
      testId,
      executionId,
      s3ReportKeyPrefix,
      entityType,
      processReportFiles = true,
      secrets,
    } = options;
    if (secrets) {
      try {
        await scrubSecretsFromReportDir(reportDir, secrets);
      } catch (error) {
        // Fail closed: never upload a report we could not scrub.
        this.logger.error(
          `Report secret scrubbing failed for test ${testId}: ${safeError(error)}`,
        );
        return {
          success: false,
          reportUrl: null,
          error: 'Report secret scrubbing failed',
        };
      }
    }

    const result = await this._uploadFromDirectory(
      reportDir,
      s3ReportKeyPrefix,
      testBucket,
      executionId,
      entityType,
      testId,
      processReportFiles,
    );
    if (result.success) {
      return {
        success: true,
        reportUrl:
          this.s3Service.getBaseUrlForEntity(entityType, executionId) +
          '/index.html',
      };
    }

    const error =
      result.error === 'No index.html found'
        ? 'Report not found'
        : result.error || 'Report upload failed';
    this.logger.warn(`HTML report upload failed for test ${testId}: ${error}`);
    return { success: false, reportUrl: null, error };
  }

  /**
   * Upload report from a specific directory
   * @private
   */
  private async _uploadFromDirectory(
    dirPath: string,
    s3ReportKeyPrefix: string,
    testBucket: string,
    executionId: string,
    entityType: string,
    testId: string,
    processReportFiles: boolean,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const reportFiles = await fs.readdir(dirPath);

      // Verify index.html exists
      if (!reportFiles.includes('index.html')) {
        return { success: false, error: 'No index.html found' };
      }

      // Process report files if needed (fix trace URLs for S3)
      if (processReportFiles) {
        await this._processReportFilesForS3(dirPath, executionId);
      }

      // Upload to S3
      await this.s3Service.uploadDirectory(
        dirPath,
        s3ReportKeyPrefix,
        testBucket,
        executionId,
        entityType,
      );

      // Note: Local directory cleanup is now handled by the execution service's finally block
      // after report upload completes, preventing disk space exhaustion

      return { success: true };
    } catch (error) {
      this.logger.error(
        `Report upload failed from ${dirPath} for test ${testId}: ${safeError(error)}`,
      );
      return {
        success: false,
        error: 'Report upload failed',
      };
    }
  }

  /**
   * Process report files to fix trace URLs for S3 compatibility
   * @private
   */
  private async _processReportFilesForS3(
    reportDir: string,
    executionId: string,
  ): Promise<void> {
    try {
      const indexPath = path.join(reportDir, 'index.html');

      if (!existsSync(indexPath)) {
        return;
      }

      const htmlContent = await fs.readFile(indexPath, 'utf-8');

      // NOTE: Previously had no-op replacements here (replacing ./data/ with ./data/)
      // The report files are already using relative paths which work correctly with S3
      // If S3 path fixing is needed in the future, implement actual path transformation

      await fs.writeFile(indexPath, htmlContent, 'utf-8');
    } catch (error) {
      this.logger.warn(
        `Failed to process report files for execution ${executionId}: ${safeError(error)}`,
      );
      // Non-critical error, continue with upload
    }
  }

  /**
   * Get the expected report S3 URL for an entity
   *
   * @param entityType Type of entity (test, job, monitor)
   * @param executionId Execution ID
   * @returns Expected S3 URL for the report
   */
  getExpectedReportUrl(
    entityType: 'test' | 'job' | 'monitor',
    executionId: string,
  ): string {
    return (
      this.s3Service.getBaseUrlForEntity(entityType, executionId) +
      '/index.html'
    );
  }
}
