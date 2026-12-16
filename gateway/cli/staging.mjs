import { createGatewayClient, GATEWAY_CONTRACT } from "../client/v1.mjs";

export { GATEWAY_CONTRACT };

export async function main(argv, deps) {
  const args = parseArgs(argv);
  const client = await createGatewayClient({
    baseUrl: deps.baseUrl,
    app: deps.app,
    secret: deps.secret,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  });
  if (args.command === "quote") return client.quote(args.tool);
  if (args.command === "find") return client.findTools(args.job);
  if (args.command === "describe") return client.describeTool(args.tool);
  if (args.command === "run") {
    return client.run(args.tool, {
      input: args.input || {},
      idempotency_key: args.idempotencyKey,
      caller: args.caller,
    });
  }
  if (args.command === "decide") return client.decide(args.approval, args.decision);
  return { status: 400, json: { error: { code: "unknown_command", message: "Command is not on the v1 contract." } }, contract_version: GATEWAY_CONTRACT.version };
}

function parseArgs(argv) {
  const command = argv[0];
  const out = { command, input: undefined };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--tool") out.tool = value;
    if (flag === "--job") out.job = value;
    if (flag === "--idempotency-key") out.idempotencyKey = value;
    if (flag === "--approval") out.approval = value;
    if (flag === "--input") out.input = JSON.parse(value);
    if (flag === "--decision") out.decision = JSON.parse(value);
    if (flag === "--caller") out.caller = JSON.parse(value);
    if (flag.startsWith("--")) i += 1;
  }
  return out;
}
