/** Far more than any real report holds, and at most a few hundred MB of memory. */
export const MAX_RUN_JSON_VALUES = 2_000_000;
/** Reports are read and saved by functions that call themselves for each level. */
export const MAX_RUN_JSON_DEPTH = 500;

/**
 * Parses JSON that a customer's script can write. Each value costs up to about 200 bytes of memory, however short its text,
 * so a file within the size limit could take gigabytes and block the worker. Long text, such as logs, is cheap.
 */
export function parseRunJson(
  file: Buffer,
  maxValues = MAX_RUN_JSON_VALUES,
): unknown {
  let values = 1;
  let depth = 0;
  let inText = false;
  for (let i = 0; i < file.length; i++) {
    const byte = file[i];
    if (inText) {
      if (byte === 0x5c) i++;
      else if (byte === 0x22) inText = false;
    } else if (byte === 0x22) inText = true;
    else if (byte === 0x2c) values++;
    // [ {
    else if (byte === 0x5b || byte === 0x7b) {
      values++;
      if (++depth > MAX_RUN_JSON_DEPTH)
        throw new Error('The JSON file is nested too deep');
      // ] }
    } else if (byte === 0x5d || byte === 0x7d) depth--;
    // e E after a digit: the database writes 1e308 out in full.
    else if (
      (byte === 0x65 || byte === 0x45) &&
      file[i - 1] >= 0x30 &&
      file[i - 1] <= 0x39
    )
      values += 20;
  }
  if (values > maxValues) throw new Error('The JSON file has too many entries');
  return JSON.parse(file.toString('utf8')) as unknown;
}
