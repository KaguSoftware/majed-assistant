const STOPWORDS = new Set(
  "a an the and or but of to in on at for from with by about as is are was were be been do does did what whats which who whom when where why how i me my we our us you your it its this that these those there here can could should would will shall have has had not no any some into than then so if".split(" "),
);

export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The words of a question that carry meaning. Passed to full-text search as an OR query. */
export function queryTerms(query: string): string[] {
  return [...new Set(tokenize(query).filter((w) => w.length > 1 && !STOPWORDS.has(w)))].slice(0, 32);
}
