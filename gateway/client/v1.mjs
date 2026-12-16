import { signRawBody } from "../src/sign.js";
import { GATEWAY_CONTRACT } from "../src/contract.js";

export { GATEWAY_CONTRACT };

export async function createGatewayClient({ baseUrl, app, secret, fetchImpl, now }) {
  async function call(method, path, body) {
    const unix = now();
    const raw = body === undefined ? "" : JSON.stringify(body);
    const signature = await signRawBody(secret, raw, unix);
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-luminara-app": app,
        "x-luminara-signature": signature,
      },
      body: method === "GET" ? undefined : raw,
    });
    const json = await response.json();
    return { status: response.status, json, contract_version: GATEWAY_CONTRACT.version };
  }
  return {
    contract_version: GATEWAY_CONTRACT.version,
    findTools(job) {
      const query = job ? `?job=${encodeURIComponent(job)}` : "";
      return call("GET", `/gw/v1/tools${query}`);
    },
    describeTool(id) {
      return call("GET", `/gw/v1/tools/${encodeURIComponent(id)}`);
    },
    quote(id) {
      return call("POST", `/gw/v1/tools/${encodeURIComponent(id)}/quote`, {});
    },
    run(id, body) {
      return call("POST", `/gw/v1/tools/${encodeURIComponent(id)}/run`, body);
    },
    decide(id, body) {
      return call("POST", `/gw/v1/approvals/${encodeURIComponent(id)}/decide`, body);
    },
  };
}
