/** Escape text for safe interpolation into HTML. The one copy — was duplicated
 *  in email-templates.ts (server) and DirectoryExplore.tsx (client map popups).
 *  Lives in lib/ so the client component doesn't pull the whole email module. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
