/** Floor to 2 decimals so 99.996 never displays as 100%; "100%" only when exactly 100. */
export function formatUptime(value: number): string {
  return `${(Math.floor(value * 100 + 1e-9) / 100).toFixed(2)}%`;
}
