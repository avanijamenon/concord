// Bundles the CLI into one dependency-free file, and copies it into the Claude Code plugin.
import { build } from "esbuild";
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";

const outfile = "dist/concord.mjs";
await build({
  entryPoints: ["src/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: false,
  legalComments: "none",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
});
chmodSync(outfile, 0o755);
mkdirSync("../../plugins/concord/dist", { recursive: true });
copyFileSync(outfile, "../../plugins/concord/dist/concord.mjs");
console.log(`built ${outfile} and plugins/concord/dist/concord.mjs`);
