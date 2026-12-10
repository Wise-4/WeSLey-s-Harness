export function tokenizeForMemory(text: string) {
  const runs = text.toLowerCase().match(/\p{Script=Han}+|[a-z0-9_$]+/gu) ?? [];
  return runs.map((run) => {
    if (!/\p{Script=Han}/u.test(run)) return { indexed: run, match: `"${run}"` };

    const chars = [...run];
    if (chars.length === 1) return { indexed: run, match: `"${run}"` };

    const bigrams = chars.slice(1).map((_, index) => chars.slice(index, index + 2).join(""));
    // Ordered bigrams use an FTS phrase so longer queries still require adjacency.
    return {
      indexed: [...chars, ...bigrams].join(" "),
      match: `"${bigrams.join(" ")}"`,
    };
  });
}

export const indexSearchText = (text: string) => tokenizeForMemory(text).map(({ indexed }) => indexed).join(" ");
export const buildSearchMatch = (query: string) => tokenizeForMemory(query).map(({ match }) => match).join(" AND ");
