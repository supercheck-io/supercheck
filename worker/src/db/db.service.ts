import { Inject, Injectable, Logger } from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { liveMonitor } from '../db/deletion-visibility';
import * as schema from './schema';
import { and, eq, sql } from 'drizzle-orm';
import { DB_PROVIDER_TOKEN } from './db.constants';

@Injectable()
export class DbService {
  private readonly logger = new Logger(DbService.name);

  constructor(
    @Inject(DB_PROVIDER_TOKEN)
    public readonly db: PostgresJsDatabase<typeof schema>,
  ) {
    this.logger.log('DbService initialized (shared connection pool).');
  }

  /**
   * Gets project information by ID
   * @param projectId The project ID
   */
  async getProjectById(projectId: string): Promise<any> {
    try {
      const project = await this.db.query.projects.findFirst({
        where: eq(schema.projects.id, projectId),
      });
      return project;
    } catch (error) {
      this.logger.error(
        `Failed to get project ${projectId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * The test a synthetic monitor runs, only while both belong to the same project: its script runs with that
   * project's variables and secrets, and the monitor's project sees the result.
   */
  async getTestById(
    testId: string,
    monitorId: string,
  ): Promise<{
    id: string;
    title: string;
    script: string;
    type: string;
    organizationId: string | null;
    projectId: string | null;
  } | null> {
    try {
      const [test] = await this.db
        .select({
          id: schema.tests.id,
          title: schema.tests.title,
          script: schema.tests.script,
          type: schema.tests.type,
          organizationId: schema.tests.organizationId,
          projectId: schema.tests.projectId,
        })
        .from(schema.tests)
        .innerJoin(
          schema.monitors,
          and(
            eq(schema.monitors.id, monitorId),
            liveMonitor(),
            sql`${schema.monitors.projectId} IS NOT DISTINCT FROM ${schema.tests.projectId}`,
            sql`${schema.monitors.organizationId} IS NOT DISTINCT FROM ${schema.tests.organizationId}`,
          ),
        )
        .where(eq(schema.tests.id, testId))
        .limit(1);
      return test || null;
    } catch (error) {
      this.logger.error(
        `Failed to get test ${testId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Gets all variables for a project
   * Used for resolving variables in synthetic monitor execution
   * @param projectId The project ID
   * @returns Array of project variable records
   */
  async getProjectVariables(projectId: string): Promise<
    {
      key: string;
      value: string;
      encryptedValue: string | null;
      isSecret: boolean;
      type: string | null;
      fileName: string | null;
      fileSize: number | null;
      mimeType: string | null;
      storagePath: string | null;
    }[]
  > {
    try {
      const variables = await this.db.query.projectVariables.findMany({
        where: eq(schema.projectVariables.projectId, projectId),
        columns: {
          key: true,
          value: true,
          encryptedValue: true,
          isSecret: true,
          type: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          storagePath: true,
        },
      });
      return variables;
    } catch (error) {
      this.logger.error(
        `Failed to get project variables for ${projectId}: ${(error as Error).message}`,
      );
      return [];
    }
  }
}
