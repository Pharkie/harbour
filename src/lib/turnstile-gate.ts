/**
 * Holds a form's submit button until its Cloudflare check has a token, so a
 * password manager's auto-submit (or a fast Enter) cannot post before the widget
 * has answered and be refused for it. Client-safe, no inline handler: the page
 * loads this from its own bundle.
 *
 * Turnstile writes its token into a hidden `cf-turnstile-response` field and
 * empties it when the token expires, so the field is the source of truth. If the
 * widget never loads (a blocker), the button is freed after `GIVE_UP_MS`, and the
 * server's refusal then says what is missing.
 */
const GIVE_UP_MS = 20_000;

export function gateTurnstileForms(): void {
  for (const form of Array.from(document.querySelectorAll<HTMLFormElement>("form"))) {
    if (!form.querySelector(".cf-turnstile")) continue;
    const buttons = Array.from(form.querySelectorAll<HTMLButtonElement>('button[type="submit"]'));
    const hasToken = (): boolean => (form.querySelector<HTMLInputElement>('input[name="cf-turnstile-response"]')?.value ?? "") !== "";
    const set = (open: boolean): void => buttons.forEach((b) => (b.disabled = !open));
    set(false);
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - started > GIVE_UP_MS) {
        window.clearInterval(timer);
        set(true);
        return;
      }
      set(hasToken());
    }, 250);
  }
}
