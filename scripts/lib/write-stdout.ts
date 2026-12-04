/**
 * Write to stdout and resolve once it is flushed. A script that calls
 * `process.exit` straight after `process.stdout.write` loses whatever a pipe
 * (`| ssh`, `| wc`) has not yet read: await this before exiting.
 */
export function writeStdout(text: string): Promise<void> {
  return new Promise((resolve, reject) => process.stdout.write(text, (e) => (e ? reject(e) : resolve())));
}
