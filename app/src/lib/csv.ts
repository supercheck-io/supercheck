/**
 * Escape one CSV cell. Cells starting with = + - @ tab or CR are prefixed with a single quote so spreadsheets
 * do not evaluate them as formulas; values with separators, quotes or line breaks are quoted.
 */
export function escapeCSV(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (/[,"\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}
