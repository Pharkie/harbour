/**
 * Download a CSV the SERVER built.
 *
 * These exports were once assembled in the browser, which meant the audit trail
 * could only carry a best-effort beacon — it recorded staff doing their job, but
 * anyone wanting to avoid it simply could. Now the bytes and the audit entry are the
 * same server operation, so "who exported the membership" has a firm answer.
 */
export async function downloadCsv(url: string, body: unknown): Promise<string> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(d.error ?? `Export failed (HTTP ${r.status})`);
  }
  const blob = await r.blob();
  // Filename comes from the server's content-disposition, so the name and the
  // contents are decided in one place.
  const match = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "");
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  const filename = match?.[1] ?? "harbour-export.csv";
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
  return filename;
}
