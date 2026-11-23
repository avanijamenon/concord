import { buildApi } from "./api.ts";
import { embed } from "./embed.ts";

const port = Number(process.env.PORT ?? 4317);
const app = await buildApi();
await embed("warm up"); // load the embedding model before taking traffic
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
