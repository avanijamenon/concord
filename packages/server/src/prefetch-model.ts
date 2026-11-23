// Downloads the embedding model into the transformers.js cache, so a container image ships with it
// and the server starts without fetching ~25 MB from Hugging Face.
import { embed } from "./embed.ts";

await embed("warm up");
console.log("embedding model cached");
