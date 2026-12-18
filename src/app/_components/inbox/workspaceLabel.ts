/**
 * "Acme · …" — the inbox spans every workspace, so each row's muted sub-line
 * starts with the workspace the item lives in. Rows with no workspace (a
 * notification about the user's account, say) show the detail alone.
 */
export function withWorkspace(
  workspace: { name: string } | null | undefined,
  detail: string,
): string {
  if (!workspace) return detail;
  return detail ? `${workspace.name} · ${detail}` : workspace.name;
}
