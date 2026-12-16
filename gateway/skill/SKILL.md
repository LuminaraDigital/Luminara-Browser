# Luminara gateway skill

Contract version: v1. File: gateway/contract/gateway.v1.json.

Rules for an agent:

1. Ask with find_tools or describe_tool. Do not invent a provider.
2. Show the price with quote_tool before a paid run. The quote is free.
3. Wait for a person when the response includes an approval link. The link shape is /gw/v1/approvals/{id}/decide. An id that starts with agent_ or bot_ cannot decide.
4. Keep the signed receipt. If the evidence says cached, the answer was not charged again.
5. Do not ask for a proxy, a CAPTCHA solve, or a robots override. If a provider refuses for robots.txt, a rate limit, or a blocked page, stop. Do not switch to a not_allowed tool.

Provider interface v1 and payment adapter ledger_hold can be replaced later without changing the receipt contract.
