import { useState } from "react";

import { PRACTICE_MODES, PRACTICE_MODE_FIELD, PRACTICE_SETTINGS_SUBMITTED_FIELD, practiceModeFrom, practiceSettingsFromMode } from "../lib/member-options";

/**
 * WHERE SOMEBODY SEES CLIENTS — one question, three answers, drawn once and
 * mounted three times.
 *
 * 🛑 ONE RADIO GROUP, AND NOTHING ON THE SCREEN EXPLAINS IT. Exactly one answer
 * is selected at all times, so the invalid state (seeing clients nowhere) is not
 * reachable in the markup, and there is nothing to lock, disable or explain in
 * a sentence. The shapes this replaced are listed above `PRACTICE_MODES` in
 * lib/member-options.ts.
 *
 * 🛑 PLAIN RADIOS IN A PLAIN FIELDSET — NOT THREE CARDS. A card that highlights
 * when chosen reads as a thing you collect rather than an answer you give. A
 * radio that looks like a radio needs no convention explaining.
 *
 * 🛑 NO HIDDEN TWIN, BECAUSE NOTHING IS DISABLED. A disabled input posts nothing
 * (see `USE_HOME_SUBMITTED_FIELD` on the home card for the case that needs a
 * twin); every radio here is live, so the group posts its own value.
 *
 * 🛑 IT IS A REACT COMPONENT SO THAT ALL THREE MOUNTS CAN SHARE IT, and the two
 * site mounts still work with scripting off. Astro server-renders the island
 * before it hydrates, every radio carries a real `name`, `value` and `form=`,
 * and the selected one is computed from the STORED answer on the server. The
 * admin record is already an island and passes `controlled` instead.
 */

export type PracticeModeSave =
  /** The two form pages: the radios post themselves, by `name` and `form=`. */
  | { kind: "form"; formId?: string }
  /** The admin island: the value is the caller's, and every change is theirs. */
  | { kind: "controlled"; onChange: (settings: string[]) => void };

/**
 * Whose practice this is, from the reader's point of view — the same split as
 * `PlaceList`'s `voice`, and only the invisible legend differs, because all
 * three mounts draw their own visible heading.
 */
const LEGEND = { own: "Where you see clients", staff: "Where they see clients" } as const;

export function PracticeModeField({
  settings,
  save,
  voice = "own",
}: {
  /** The member's stored `settings` array. Empty reads as both — see the lib. */
  settings: readonly string[] | null | undefined;
  save: PracticeModeSave;
  voice?: "own" | "staff";
}) {
  // Only the `form` mounts own their state; the controlled one re-renders from
  // its parent, so reading `settings` there is reading the live answer.
  const [own, setOwn] = useState<string>(() => practiceModeFrom(settings));
  const chosen = save.kind === "form" ? own : practiceModeFrom(settings);
  const isForm = save.kind === "form";
  const formId = save.kind === "form" ? save.formId : undefined;

  const choose = (value: string): void => {
    if (save.kind === "controlled") save.onChange(practiceSettingsFromMode(value) ?? []);
    else setOwn(value);
  };

  return (
    <fieldset className="border-0 p-0" data-practice-mode>
      <legend className="sr-only">{LEGEND[voice]}</legend>
      <div className="flex flex-col gap-2.5">
        {PRACTICE_MODES.map((m) => (
          <label key={m.value} className="flex cursor-pointer items-center gap-2.5 text-small" data-practice-mode-option={m.value}>
            <input
              type="radio"
              name={isForm ? PRACTICE_MODE_FIELD : undefined}
              value={m.value}
              form={formId}
              checked={chosen === m.value}
              onChange={() => choose(m.value)}
            />
            <span>{m.label}</span>
          </label>
        ))}
      </div>
      {/* Says the question was PUT, so a post from a page that does not draw
          this control leaves `settings` alone rather than reading its silence as
          an answer. */}
      {isForm && <input type="hidden" name={PRACTICE_SETTINGS_SUBMITTED_FIELD} value="1" form={formId} />}
    </fieldset>
  );
}
