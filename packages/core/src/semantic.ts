export function normalizeEmbedding(value: unknown, dimensions: number): number[] | undefined {
  if (!Array.isArray(value) || value.length !== dimensions) return undefined;
  const vector = Array.from(value) as unknown[];
  if (!vector.every((component): component is number => typeof component === "number" && Number.isFinite(component))) {
    return undefined;
  }
  const scale = Math.max(...vector.map(Math.abs));
  if (scale === 0) return undefined;
  const scaled = vector.map((component) => component / scale);
  const magnitude = Math.hypot(...scaled);
  return scaled.map((component) => component / magnitude);
}

/** The dot product of two normalized, same-width embeddings is their cosine similarity. */
export function embeddingSimilarity(query: readonly number[], candidate: readonly number[]): number {
  return candidate.reduce((score, component, index) => score + component * query[index]!, 0);
}
