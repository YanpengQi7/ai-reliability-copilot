// Bundles the investigator in ../src/lib with the CLI commands into dist/, so
// that the npm package has no dependencies and needs no web server.
//
//   npm run build:cli     (also runs before `npm pack` and `npm publish`)

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const cli = dirname(fileURLToPath(import.meta.url)), root = dirname(cli);

const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ["cli/src/main.ts"],
  outfile: "cli/dist/agent.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  metafile: true,
  logLevel: "warning",
  // Some bundled CommonJS packages call require() for Node's own modules.
  banner: { js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);' },
  plugins: [{
    name: "no-knowledge-base",
    setup: ({ onResolve }) => onResolve({ filter: /(^|\/)kb$/ }, () => ({ path: join(cli, "src/noKnowledgeBase.ts") })),
  }],
});

const packages = new Map();
for (const file of Object.keys(metafile.inputs)) {
  const match = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(file);
  if (match) packages.set(match[2], join(root, match[1]));
}
const unwanted = [...packages.keys()].filter(name => /^(next|react|openai|@supabase\/.+)$/.test(name));
if (unwanted.length) throw new Error(`The CLI must stay free of the web app and the database client, but it now includes ${unwanted.join(", ")}.`);

// The bundle redistributes these packages, so their licences go with it.
const licences = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => {
  const { version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find(entry => /^licen[cs]e/i.test(entry));
  if (!license && !file) throw new Error(`${name} states no licence, so it cannot be redistributed.`);
  return `${name} ${version} (${license ?? "see below"})\n\n${file ? readFileSync(join(dir, file), "utf8").trim() : "The package has no licence file."}\n`;
});
writeFileSync(join(cli, "dist/THIRD_PARTY_LICENSES.txt"), licences.join(`\n${"-".repeat(72)}\n\n`));
console.log(`Built cli/dist/agent.mjs with ${packages.size} bundled packages.`);
