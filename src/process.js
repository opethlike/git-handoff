import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const MAX_BYTES = 128 * 1024 * 1024;
const exec = promisify(execFile);

export async function run(program, args, { input, timeout = 120_000, ...options } = {}) {
  const result = exec(program, args, {
    encoding: 'buffer',
    maxBuffer: MAX_BYTES,
    timeout,
    ...options,
  });
  if (input !== undefined) {
    result.child.stdin.on('error', () => {});
    result.child.stdin.end(input);
  }
  try {
    return (await result).stdout;
  } catch (error) {
    const detail = error.stderr?.toString().trim().slice(-3000);
    throw new Error(detail || error.message, { cause: error });
  }
}
