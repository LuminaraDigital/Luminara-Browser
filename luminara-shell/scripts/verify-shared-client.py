"""Independent client process for the live Electron read-only share smoke."""

import json
import sys
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError


def main():
    # The parent supplies the short-lived grant over stdin.
    test = json.loads(sys.stdin.readline())
    info = test["connection"]
    tid = info["target_id"]
    client = LuminaraAgentClient(info["base_url"], token=info["token"], timeout=4)
    tabs = client.connect()["data"]["browser"]["tabs"]
    assert [tab["target_id"] for tab in tabs] == [tid]
    page = client.observe(target_id=tid)["data"]["outline"]
    assert test["marker"] in page and test["decoy"] not in page and "private-fixture" not in page
    rows = client.extract(target_id=tid)["data"]["extracted"]["rows"]
    assert len(rows) == 1 and rows[0]["Record"] == test["marker"]
    assert "?" not in rows[0]["_source_url"]
    schema = {"type": "object", "properties": {"Record": {"type": "string"}}, "required": ["Record"]}
    taught = client.extract(target_id=tid, schema=schema, save_recipe=True)
    assert taught["schema_validation"]["valid"]
    assert client.extract(target_id=tid, recipe_id=taught["recipe_id"])["structured_data"] == [{"Record": test["marker"]}]
    renamed = {"type": "object", "properties": {"SKU": {"type": "string"}}, "required": ["SKU"]}
    failed = client.extract(target_id=tid, schema=renamed)
    assert not failed["schema_validation"]["valid"]
    repaired = client.repair(target_id=tid, schema=renamed, evidence=failed["schema_validation"]["errors"])
    assert repaired["data"]["repair"]["status"] == "repaired" and repaired["data"]["repair"]["model_calls"] == 0
    assert repaired["data"]["parent_receipt_id"] != repaired["data"]["child_receipt_id"]
    assert client.extract(target_id=tid, recipe=repaired["recipe"])["structured_data"] == [{"SKU": "A-1"}]

    def rpc(target):
        request = Request(info["base_url"] + "/api/agent/mcp", headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + info["token"],
        }, data=json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "browser_extract_structured", "arguments": {"target_id": target}},
        }).encode())
        with urlopen(request, timeout=4) as response:
            return json.load(response)

    assert rpc(tid)["result"]["structuredContent"]["extracted"]["rows"] == rows
    denied = rpc(test["decoyId"])["result"]
    assert denied["isError"] and denied["structuredContent"]["outcome"] == "blocked"
    try:
        client.extract(target_id=test["decoyId"])
    except LuminaraAPIError as exc:
        assert exc.status == 403 and exc.outcome == "blocked"
    else:
        raise AssertionError("Decoy access succeeded")
    print("verified", flush=True)


if __name__ == "__main__":
    main()
