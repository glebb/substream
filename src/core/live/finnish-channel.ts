/** Finnish provider naming scope; this is eligibility, not subtitle evidence. */
export function isFinnishLiveChannel(name: string): boolean {
  return /^\s*(?:FI|FIN|FINLAND)\s*:/i.test(name);
}
