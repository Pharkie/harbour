/**
 * Holds a form's submit until its Cloudflare check has a token, so a password
 * manager's auto-submit (or a fast Enter, or a script's requestSubmit()) cannot
 * post before the widget has answered and be refused for it. Client-safe, no
 * inline handler: the page loads this from its own bundle.
 *
 * Turnstile writes its token into a hidden `cf-turnstile-response` field and
 * empties it when the token expires, so the field is the source of truth and is
 * followed for as long as the page is open. Only if the field NEVER appears (a
 * blocker stopped the widget) is the form freed, after `GIVE_UP_MS`, and the
 * server's refusal then says what is missing.
 */
const GIVE_UP_MS = 20_000;

export function gateTurnstileForms(): void {
  for (const form of Array.from(document.querySelectorAll<HTMLFormElement>("form"))) {
    if (!form.querySelector(".cf-turnstile")) continue;
    const buttons = Array.from(form.querySelectorAll<HTMLButtonElement>('button[type="submit"]'));
    const field = (): HTMLInputElement | null => form.querySelector<HTMLInputElement>('input[name="cf-turnstile-response"]');
    const hasToken = (): boolean => (field()?.value ?? "") !== "";
    const started = Date.now();
    let freed = false;
    const sync = (): void => {
      if (!freed && !field() && Date.now() - started > GIVE_UP_MS) freed = true;
      const open = freed || hasToken();
      buttons.forEach((b) => (b.disabled = !open));
    };
    form.addEventListener("submit", (e) => {
      sync();
      if (!freed && !hasToken()) e.preventDefault();
    });
    sync();
    window.setInterval(sync, 250);
  }
}
