import { registersShown, type RegisterShown } from "../../src/lib/member-options.js";

/** A directory entry's Registered with, as the service builds it. */
export const reg = (...keys: string[]): RegisterShown[] => registersShown(keys.map((body) => ({ body })), {});
