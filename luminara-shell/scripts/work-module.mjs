import { buildSync } from "esbuild";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export function load(name, mocks = {}, globals = {}) {
  const mod = { exports: {} };
  const bundle = buildSync({
    entryPoints: ["src/" + name + ".ts"],
    write: false,
    platform: "node",
    bundle: true,
    format: "cjs",
    packages: "external",
  });
  new Function("module", "require", ...Object.keys(globals), bundle.outputFiles[0].text)(
    mod,
    (id) => mocks[id] ?? require(id),
    ...Object.values(globals),
  );
  return mod.exports;
}
