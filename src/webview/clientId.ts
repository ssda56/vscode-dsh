/** Client-side operation/edit id; the host still validates every id and deduplicates operations. */
export function createClientId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'view-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}
