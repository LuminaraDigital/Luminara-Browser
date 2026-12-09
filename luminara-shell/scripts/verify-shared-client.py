"""Independent client process for the live Electron read-only share smoke."""

import json
import sys
import time
from urllib.request import Request, urlopen

from forge.agent_client import LuminaraAgentClient, LuminaraAPIError


def check_site_batch(client, test):
    origin = test["origin"]
    assert "scrape" in client.connect()["data"]["capabilities"]["operations"]
    try:
        client.start_batch([origin.replace("127.0.0.1", "localhost") + "/batch/forbidden"])
    except LuminaraAPIError as exc:
        assert exc.status in (400, 403)
    else:
        raise AssertionError("Outside origin was accepted")

    def until(handle, ready):
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline:
            progress = client.batch_progress(handle)["data"]
            if ready(progress):
                return progress
            time.sleep(0.03)
        raise AssertionError("Batch progress timed out")

    paths = ["/batch/catalog", "/batch/slow", "/batch/missing", "/batch/retry", "/batch/active"]
    source = [origin + path for path in paths]
    handle = client.start_batch(source, concurrency=1)["data"]
    until(handle, lambda p: p["completed"] >= 1)
    client.cancel_batch(handle)
    paused = until(handle, lambda p: p["status"] in ("CANCELLED", "PAUSED"))
    assert 0 < paused["completed"] < len(source)
    client.resume_batch(handle)
    result = until(handle, lambda p: p["status"] == "COMPLETED")
    outcomes = {item["url"]: item for item in result["items"]}
    assert len(outcomes) == len(source)
    assert outcomes[source[0]]["rows"][0]["Record"] == "catalog"
    assert outcomes[source[1]]["rows"][0]["Record"] == "slow"
    assert outcomes[source[2]]["status"] == "FAILED" and not outcomes[source[2]]["rows"]
    assert outcomes[source[3]]["rows"][0]["Record"] == "retry" and outcomes[source[3]]["attempts"] == 2
    assert outcomes[source[4]]["status"] == "PAUSED_HUMAN_HANDOFF"
    # Preserve this running handle so closing the shared document must retire queued work.
    client.start_batch([origin + "/batch/takeover", origin + "/batch/queued"], concurrency=1)


def main():
    # The parent supplies the short-lived grant over stdin.
    test = json.loads(sys.stdin.readline())
    info = test["connection"]
    tid = info["target_id"]
    client = LuminaraAgentClient(info["base_url"], token=info["token"], timeout=4)
    if test.get("batch"):
        check_site_batch(client, test)
        print("verified", flush=True)
        return
    tabs = client.connect()["data"]["browser"]["tabs"]
    assert [tab["target_id"] for tab in tabs] == [tid]
    try:
        client.start_batch(["https://catalog.test/"])
    except LuminaraAPIError as exc:
        assert exc.status == 403
    else:
        raise AssertionError("A single-tab grant allowed a batch")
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
