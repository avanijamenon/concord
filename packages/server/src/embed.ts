// Goal embeddings for candidate retrieval. Local model, no API key:
// all-MiniLM-L6-v2 (384 dims), downloaded once from Hugging Face and cached.
import type { FeatureExtractionPipeline } from "@huggingface/transformers";

export const EMBED_DIM = 384;
let extractor: Promise<FeatureExtractionPipeline> | null = null;

async function getExtractor(): Promise<FeatureExtractionPipeline> {
  if (!extractor) {
    extractor = import("@huggingface/transformers").then(({ pipeline }) =>
      (pipeline as (task: string, model: string) => Promise<FeatureExtractionPipeline>)("feature-extraction", "Xenova/all-MiniLM-L6-v2"));
  }
  return extractor;
}

export async function embed(text: string): Promise<number[]> {
  const fx = await getExtractor();
  const out = await fx(text, { pooling: "mean", normalize: true });
  return Array.from(out.data as Float32Array);
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
