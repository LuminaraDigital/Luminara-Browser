import contract from "../contract/gateway.v1.json" with { type: "json" };

export const GATEWAY_CONTRACT = contract;

export function approvalLink(id) {
  return contract.approval_link_template.replace("{id}", id);
}
