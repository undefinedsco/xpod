export function isCollectionQueryUnsupported(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Document-mode collection queries over plain LDP are not supported/i.test(message)
    || /Invalid SPARQL endpoint response from .*HTTP status (?:404|405|501)\b/i.test(message);
}
