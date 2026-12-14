/**
 * Latency measurement for the hosted API.
 * Prints p50 and p95. It does not compare them to a target.
 * The owner sets any latency or load target separately.
 */

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Number(sorted[index].toFixed(3));
}

export async function runLoad({ n, requestFn }) {
  const samples = [];
  const statuses = [];
  for (let i = 0; i < n; i += 1) {
    const started = performance.now();
    const res = await requestFn(i);
    samples.push(performance.now() - started);
    statuses.push(res.status);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: samples.length,
    statuses,
    p50_ms: quantile(sorted, 0.5),
    p95_ms: quantile(sorted, 0.95),
    min_ms: Number(sorted[0].toFixed(3)),
    max_ms: Number(sorted[sorted.length - 1].toFixed(3)),
    note: "Measurement only. No latency target is defined in this repository.",
  };
}

async function main() {
  const { register } = await import("node:module");
  register(
    "data:text/javascript," +
      encodeURIComponent(
        'export async function resolve(s,c,n){return s==="cloudflare:workers"?{shortCircuit:true,url:"data:text/javascript,export class DurableObject{constructor(ctx,env){this.ctx=ctx;this.env=env;}}"}:n(s,c);}'
      )
  );
  const { startPreview } = await import("./hosted_preview.mjs");
  const { base, close } = await startPreview();
  const key = process.env.LUMINARA_API_KEY;
  if (!key) {
    console.error("Set LUMINARA_API_KEY to a key minted on this preview.");
    await close();
    process.exit(2);
  }
  const report = await runLoad({
    n: Number(process.env.LUMINARA_LOAD_N || 20),
    requestFn: (i) =>
      fetch(`${base}/v1/search`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: `luminara load ${i}`, numResults: 3, type: "auto" }),
      }),
  });
  console.log(JSON.stringify(report, null, 2));
  await close();
}

if (process.argv[1] && process.argv[1].endsWith("hosted_load.mjs")) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : "load_failed");
    process.exit(1);
  });
}
