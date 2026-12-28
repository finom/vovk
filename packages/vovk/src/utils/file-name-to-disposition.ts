export function fileNameToDisposition(filename: string): string {
  // half of an emoji, as text.slice() leaves, has no UTF-8 form
  const name = filename.replace(/\p{Surrogate}/gu, '\uFFFD');
  return `attachment; filename="${name.replace(/[^\x20-\x7E]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
