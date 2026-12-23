/**
 * Copyright (c) Rui Figueira.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
/**
 * Applies newly recorded actions to code the user edited by hand, leaving everything else as typed.
 *
 * `before` and `after` are the generated lines of the recording before and after the change. The
 * last action can still change after it was written (typing extends a fill, a click gains a dialog
 * handler), so a line that is still in the code as generated is updated in place, unless the user
 * wrote the same line as well and it is not clear which one was recorded.
 */
export function mergeRecordedActions(code: string, before: string[], after: string[]): string {
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (before[i] === after[i])
      continue;

    const isRecorded = before[i] !== undefined && countLine(code, before[i]) <= countLine(before.join('\n'), before[i]);
    const start = !isRecorded ? -1 : `\n${code}\n`.lastIndexOf(`\n${before[i]}\n`);
    if (start === -1) {
      // A new action, or one whose line the user changed or removed: theirs stays, this one is added.
      if (after[i] !== undefined)
        code = appendToTest(code, after[i]);
    } else if (after[i] === undefined) {
      code = code.slice(0, start) + code.slice(start + before[i].length + 1);
    } else {
      code = code.slice(0, start) + after[i] + code.slice(start + before[i].length);
    }
  }
  return code;
}

function countLine(code: string, text: string) {
  let count = 0;
  for (let i = -1; (i = `\n${code}\n`.indexOf(`\n${text}\n`, i + 1)) !== -1;)
    count++;
  return count;
}

function appendToTest(code: string, text: string) {
  // the last line that only closes the test callback, however the user formats it
  const end = code.search(/\n[ \t]*\}[ \t]*\)[ \t]*;?\s*$/);
  return end === -1 ? `${code}\n${text}` : `${code.slice(0, end)}\n${text}${code.slice(end)}`;
}
