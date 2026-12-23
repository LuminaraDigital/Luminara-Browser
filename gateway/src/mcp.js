import { GATEWAY_CONTRACT, approvalLink } from "./contract.js";
import { signRawBody } from "./sign.js";
import { teamLayerEnabled } from "./team_layer.js";
import { encodeProvenanceHeader, signDelegatedEnvelope } from "./provenance.js";
import { supervisedActionEnabled } from "./supervised.js";

const APP_SECRETS = {
  suite: "LUMINARA_GATEWAY_HMAC_SUITE",
  lsi: "LUMINARA_GATEWAY_HMAC_LSI",
  browser: "LUMINARA_GATEWAY_HMAC_BROWSER",
};

const TOOLS = ["find_tools", "describe_tool", "quote_tool", "run_tool"];
const ACTION_TOOLS = [
  "action_observe",
  "action_propose",
  "action_annotate",
  "action_status",
  "action_resume_check",
  "action_stop",
];

function toolsFor(env) {
  return supervisedActionEnabled(env) ? TOOLS.concat(ACTION_TOOLS) : TOOLS;
}

export async function handleMcpRequest({ rawBody, env, app, clock, dispatch }) {
  let message;
  try {
    message = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return rpcError(null, "invalid_json", "Request body must be JSON.");
  }
  const id = message.id ?? null;
  if (message.method === "initialize") {
    return rpcResult(id, {
      protocolVersion: GATEWAY_CONTRACT.mcp_version,
      contract_version: GATEWAY_CONTRACT.version,
      capabilities: { tools: {} },
    });
  }
  if (message.method === "tools/list") {
    return rpcResult(id, {
      contract_version: GATEWAY_CONTRACT.version,
      tools: toolsFor(env).map((name) => ({ name, contract_version: GATEWAY_CONTRACT.version })),
    });
  }
  if (message.method !== "tools/call") {
    return rpcError(id, "method_not_found", "MCP method is not supported.");
  }
  const name = message.params && message.params.name;
  const args = (message.params && message.params.arguments) || {};
  const secret = env[APP_SECRETS[app]];
  if (!secret || !toolsFor(env).includes(name)) {
    return rpcError(id, "tool_not_found", "Tool is not on the v1 contract.");
  }
  const call = restCall(name, args);
  const raw = call.body === undefined ? "" : JSON.stringify(call.body);
  const signature = await signRawBody(secret, raw, clock);
  const headers = {
    "content-type": "application/json",
    "x-luminara-app": app,
    "x-luminara-signature": signature,
  };
  if (teamLayerEnabled(env)) {
    const actorId = typeof args.actor_id === "string" && /^(agent_|bot_).+$/.test(args.actor_id)
      ? args.actor_id
      : `agent_${app}_mcp`;
    const envelope = await signDelegatedEnvelope({
      app,
      actorId,
      rawBody: raw,
      secret,
      nowUnix: clock,
    });
    headers["x-luminara-provenance"] = encodeProvenanceHeader(envelope);
  }
  const response = await dispatch(new Request(`https://gateway.internal${call.path}`, {
    method: call.method,
    headers,
    body: call.method === "GET" ? undefined : raw,
  }));
  const json = await response.json();
  return rpcResult(id, {
    contract_version: GATEWAY_CONTRACT.version,
    mcp_version: GATEWAY_CONTRACT.mcp_version,
    rest_status: response.status,
    approval_link: json.approval_link || (json.approval ? approvalLink(json.approval.id) : null),
    content: [{ type: "json", json }],
  });
}

function restCall(name, args) {
  if (name === "find_tools") {
    const job = args.job ? `?job=${encodeURIComponent(args.job)}` : "";
    return { method: "GET", path: `/gw/v1/tools${job}` };
  }
  if (name === "describe_tool") return { method: "GET", path: `/gw/v1/tools/${encodeURIComponent(args.tool_id || "")}` };
  if (name === "quote_tool") return { method: "POST", path: `/gw/v1/tools/${encodeURIComponent(args.tool_id || "")}/quote`, body: {} };
  if (name === "action_observe") {
    const tenant = args.tenant_id ? `?tenant_id=${encodeURIComponent(args.tenant_id)}` : "";
    return { method: "GET", path: `/gw/v1/leases/${encodeURIComponent(args.lease_id || "")}${tenant}` };
  }
  if (name === "action_propose" || name === "action_annotate") {
    return { method: "POST", path: "/gw/v1/proposals", body: args };
  }
  if (name === "action_status") {
    const tenant = args.tenant_id ? `?tenant_id=${encodeURIComponent(args.tenant_id)}` : "";
    return { method: "GET", path: `/gw/v1/proposals/${encodeURIComponent(args.proposal_id || "")}${tenant}` };
  }
  if (name === "action_resume_check") {
    const tenant = args.tenant_id ? `?tenant_id=${encodeURIComponent(args.tenant_id)}` : "";
    return { method: "GET", path: `/gw/v1/jobs/${encodeURIComponent(args.job_id || "")}/receipts${tenant}` };
  }
  if (name === "action_stop") {
    return { method: "POST", path: "/gw/v1/stop", body: args };
  }
  return {
    method: "POST",
    path: `/gw/v1/tools/${encodeURIComponent(args.tool_id || "")}/run`,
    body: {
      input: args.input || {},
      idempotency_key: args.idempotency_key,
      caller: args.caller,
      batch_id: args.batch_id,
      prev_receipt_id: args.prev_receipt_id,
    },
  };
}

function rpcResult(id, result) {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "cache-control": "no-store" } });
}

function rpcError(id, code, message) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status: 400, headers: { "cache-control": "no-store" } });
}
