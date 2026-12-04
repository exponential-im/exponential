/**
 * React Query `retry` for Team time's reads: a refusal (not an owner or
 * admin, or nobody by that name in the workspace) will not change on a
 * retry, so it is shown at once; anything else gets the usual three tries.
 */
export function retryUnlessRefused(
  failureCount: number,
  error: { data?: { code?: string } | null },
): boolean {
  const code = error.data?.code;
  if (code === "NOT_FOUND" || code === "FORBIDDEN") return false;
  return failureCount < 3;
}
