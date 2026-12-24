/** `symbol` without type arguments and indexes, however deep they nest: `Map<string, List<T>>.get` is `Map.get`. */
export function withoutBrackets(symbol: string): string {
  const shorter = symbol.replace(/<[^<>]*>|\[[^[\]]*\]/g, '');
  return shorter === symbol ? symbol : withoutBrackets(shorter);
}
