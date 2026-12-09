import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({options:{out:{type:"string"}, pairs:{type:"string",default:"10"}, check:{type:"boolean"}}});
if (!values.check && !values.out) throw new Error("Pass --out NEW_DIRECTORY to record a benchmark.");
if (values.check && process.env.LUMINARA_SMOKE_UNIT_ONLY === "1") process.exit(0);
const root = fileURLToPath(new URL("../", import.meta.url));
const profile = await mkdtemp(path.join(os.tmpdir(), "luminara-batch-fixture-"));
try {
  const marker = path.join(profile, "luminara-v4-config.json.tmp");
  await mkdir(marker);
  await writeFile(path.join(marker, "smoke-sentinel"), "isolated settings failure fixture");
  const env = {...process.env, LUMINARA_SMOKE_TEST:"1", LUMINARA_BATCH_SMOKE:values.check ? "1" : "",
    LUMINARA_SHARED_BENCH_OUT:values.out ? path.resolve(values.out) : "", LUMINARA_SHARED_BENCH_PAIRS:values.pairs};
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = createRequire(import.meta.url)("electron");
  const child = spawn(electron, [root, "--user-data-dir=" + profile], {cwd:root, stdio:"inherit", env});
  const timeout = setTimeout(() => child.kill(), values.check ? 25000 : 30 * 60 * 1000);
  try {
    const code = await new Promise((resolve, reject) => {child.once("error", reject); child.once("close", resolve);});
    if (code !== 0) throw new Error("Electron site-batch verification failed.");
  } finally { clearTimeout(timeout); }
} finally {
  await rm(profile, {recursive:true, force:true, maxRetries:5});
}
