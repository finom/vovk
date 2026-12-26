/** The indentation and the final newline of a JSON file, so an edit keeps them */
export function getJSONFileFormat(text: string): { indent: string; finalNewline: string } {
  const indent = /^([ \t]+)\S/m.exec(text)?.[1] ?? '  ';
  const finalNewline = /(\r?\n)$/.exec(text)?.[1] ?? '';
  return { indent, finalNewline };
}
