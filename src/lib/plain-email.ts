// 🛑 ONE RULE, BOTH WAYS, FOR A SIGN-IN EMAIL SET WITH AN API KEY: the address
// a hold shows its owner is the address that would be stored and mailed. A key
// may set only a plain ASCII address (no quoted local part, no name and angle
// brackets, no Unicode), and the hold shows it exactly as sent. A punycode
// domain (`xn--…`) is plain ASCII, so it passes and shows as it is.

const PLAIN_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,}$/i;

/** True for a plain ASCII address of at most 254 characters. Pass it as it
 *  will be stored (trimmed, lower case). */
export const isPlainEmail = (address: string): boolean => address.length <= 254 && PLAIN_EMAIL.test(address);

/** The address as a key's request would store it, or null when it sent none
 *  or something that is not a string. */
export const keyEmailOf = (value: unknown): string | null => (typeof value === "string" ? value.trim().toLowerCase() : null);
