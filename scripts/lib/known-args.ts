/**
 * Argument check for scripts that destroy data: any argument the script does
 * not know is refused, so a mistyped or exploratory flag (`--help`) can never
 * reach the destructive part.
 */
export type ArgVerdict = { readonly ok: true } | { readonly ok: false; readonly exit: number; readonly message: string };

export function checkArgs(args: readonly string[], known: readonly string[], usage: string): ArgVerdict {
  if (args.includes("--help") || args.includes("-h")) return { ok: false, exit: 0, message: usage };
  const unknown = args.filter((a) => !known.includes(a));
  if (unknown.length > 0) return { ok: false, exit: 2, message: `Unknown argument: ${unknown.join(" ")}. Nothing was changed.\n${usage}` };
  return { ok: true };
}

/** Exit the process unless every argument is known (--help prints usage, exit 0). */
export function requireKnownArgs(args: readonly string[], known: readonly string[], usage: string): void {
  const v = checkArgs(args, known, usage);
  if (v.ok) return;
  (v.exit === 0 ? console.log : console.error)(v.message);
  process.exit(v.exit);
}
