import {
  ANOTHER_REGISTER,
  ANOTHER_REGISTER_LABEL,
  BODY_NAME_MAX,
  MEMBERSHIP_BODIES,
  OTHER_MEMBERSHIP,
  OTHER_MEMBERSHIP_LABEL,
  REGISTER_NUMBER_MAX,
  REGISTERS,
  throughSociety,
  type MembershipEntry,
  type RegisteredEntry,
} from "../lib/member-options";
import { inputCls, lbl } from "./field-styles";
import { ORG_SHORT_NAME } from "../lib/org";

/**
 * Find a Therapist's two lists on the record's Listing screen: the member's own
 * page and the wizard draw the same in Astro (components/site/RegistersField.astro).
 *
 * 🛑 UKCP THROUGH THE SOCIETY IS TICKED AND LOCKED HERE TOO: it follows the record's
 * UKCP registration, which is set on the record, not on this list.
 */
export function RegistersFields({
  registeredWith,
  memberOf,
  ukcpRegistered,
  onChange,
}: {
  registeredWith: RegisteredEntry[];
  memberOf: MembershipEntry[];
  ukcpRegistered: boolean;
  onChange: (patch: { registeredWith?: RegisteredEntry[]; memberOf?: MembershipEntry[] }) => void;
}) {
  const reg = (key: string) => registeredWith.find((r) => r.body === key);
  const setReg = (key: string, next: RegisteredEntry | null) =>
    onChange({ registeredWith: next ? (reg(key) ? registeredWith.map((r) => (r.body === key ? next : r)) : [...registeredWith, next]) : registeredWith.filter((r) => r.body !== key) });
  const mem = (key: string) => memberOf.find((m) => m.body === key);
  const setMem = (key: string, next: MembershipEntry | null) =>
    onChange({ memberOf: next ? (mem(key) ? memberOf.map((m) => (m.body === key ? next : m)) : [...memberOf, next]) : memberOf.filter((m) => m.body !== key) });

  const regRows = [...REGISTERS.map((r) => ({ key: r.key, label: r.label })), { key: ANOTHER_REGISTER, label: ANOTHER_REGISTER_LABEL }];
  const memRows = [...MEMBERSHIP_BODIES.map((m) => ({ key: m.key, label: m.label })), { key: OTHER_MEMBERSHIP, label: OTHER_MEMBERSHIP_LABEL }];

  return (
    <>
      <div className="sm:col-span-2">
        <span className={lbl}>Registered with</span>
        <ul className="mt-1.5 grid gap-x-4 gap-y-1 sm:grid-cols-2">
          {regRows.map((r) => {
            const locked = r.key === "UKCP" && throughSociety(ukcpRegistered);
            const held = reg(r.key) ?? (locked ? { body: "UKCP" } : undefined);
            return (
              <li key={r.key} className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm pointer-fine:min-h-9">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={held != null}
                    disabled={locked}
                    onChange={(e) => setReg(r.key, e.target.checked ? { body: r.key, ...(r.key === ANOTHER_REGISTER ? { name: "" } : {}) } : null)}
                  />
                  {locked ? `${r.label}, through the ${ORG_SHORT_NAME}` : r.label}
                </label>
                {held && r.key === ANOTHER_REGISTER && (
                  <input
                    className={`${inputCls} w-48`}
                    aria-label="Name of the register or licence"
                    placeholder="Its name"
                    maxLength={BODY_NAME_MAX}
                    value={held.name ?? ""}
                    onChange={(e) => setReg(r.key, { ...held, name: e.target.value })}
                  />
                )}
                {held && (
                  <input
                    className={`${inputCls} w-32`}
                    aria-label={`${r.key === ANOTHER_REGISTER ? "Its" : r.label} number`}
                    placeholder="Number"
                    maxLength={REGISTER_NUMBER_MAX}
                    value={held.number ?? ""}
                    onChange={(e) => setReg(r.key, { ...held, number: e.target.value })}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="sm:col-span-2">
        <span className={lbl}>Member of</span>
        <ul className="mt-1.5 grid gap-x-4 gap-y-1 sm:grid-cols-2">
          {memRows.map((m) => {
            const held = mem(m.key);
            return (
              <li key={m.key} className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 text-ui-sm pointer-fine:min-h-9">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={held != null} onChange={(e) => setMem(m.key, e.target.checked ? { body: m.key, ...(m.key === OTHER_MEMBERSHIP ? { name: "" } : {}) } : null)} />
                  {m.label}
                </label>
                {held && m.key === OTHER_MEMBERSHIP && (
                  <input
                    className={`${inputCls} w-48`}
                    aria-label="Name of the body"
                    placeholder="Its name"
                    maxLength={BODY_NAME_MAX}
                    value={held.name ?? ""}
                    onChange={(e) => setMem(m.key, { ...held, name: e.target.value })}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}
