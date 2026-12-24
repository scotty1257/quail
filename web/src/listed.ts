/** Names in a sentence: "a", "a and b", "a, b and c", and past `most` of them "a, b, c and 2 more". */
export function listed(names: string[], most = names.length): string {
  const more = names.length - most;
  const shown = more > 0 ? [...names.slice(0, most), `${more} more`] : names;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}
