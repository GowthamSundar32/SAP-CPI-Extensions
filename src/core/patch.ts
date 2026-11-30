/** A replacement of source[start, end) with `text`. Insertions have start === end. */
export interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * Apply non-overlapping edits to `source`. Edits at the same offset keep the
 * order in which they were given. Throws if two edits overlap.
 */
export function applyEdits(source: string, edits: Edit[]): string {
  const sorted = edits
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.start - b.e.start || a.e.end - b.e.end || a.i - b.i)
    .map(x => x.e);

  let out = '';
  let cursor = 0;
  for (const e of sorted) {
    if (e.start < cursor) throw new Error(`Overlapping edits at offset ${e.start}`);
    if (e.end < e.start) throw new Error(`Invalid edit range ${e.start}-${e.end}`);
    out += source.slice(cursor, e.start) + e.text;
    cursor = e.end;
  }
  return out + source.slice(cursor);
}
