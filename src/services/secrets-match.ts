import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Do two shared secrets match, compared in constant time? Both are hashed
 * first, so the comparison takes as long whatever their lengths and however
 * much of the start a guess gets right.
 */
export const secretsMatch = (a: string, b: string): boolean =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
