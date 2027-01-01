import { CronExpressionParser } from 'cron-parser';

/**
 * Calculates the next run date for a given cron expression
 * @param cronExpression The cron expression to calculate next run date from
 * @returns A Date object representing the next run date or null if invalid
 */
export function getNextRunDate(cronExpression: string | null | undefined): Date | null {
  if (!cronExpression) return null;
  
  try {
    // Parse the cron expression
    const expression = CronExpressionParser.parse(cronExpression, {
      currentDate: new Date(),
      tz: 'UTC' // Assuming UTC timezone for consistency
    });
    
    // Get the next date
    return expression.next().toDate();
  } catch (error) {
    console.error(`Error parsing cron expression: ${cronExpression}`, error);
    return null;
  }
}
