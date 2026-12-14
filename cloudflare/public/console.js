(() => {
  const form = document.getElementById("searchForm");
  const keyInput = document.getElementById("apiKey");
  const queryInput = document.getElementById("query");
  const statusEl = document.getElementById("status");
  const resultsEl = document.getElementById("results");
  const storageKey = "luminara_hosted_api_key";

  try {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) keyInput.value = saved;
  } catch (_err) {
    /* sessionStorage can be blocked; the field still works. */
  }

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function renderResults(payload) {
    resultsEl.replaceChildren();
    const rows = Array.isArray(payload.results) ? payload.results : [];
    if (!rows.length) {
      setStatus("No results.");
      return;
    }
    setStatus(`${rows.length} result${rows.length === 1 ? "" : "s"}.`);
    for (const row of rows) {
      const card = document.createElement("article");
      const title = document.createElement("a");
      title.href = String(row.url || "");
      title.textContent = String(row.title || row.url || "Result");
      title.rel = "noreferrer";
      const text = document.createElement("p");
      text.textContent = String(row.text || "");
      card.append(title, text);
      resultsEl.append(card);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const apiKey = keyInput.value.trim();
    const query = queryInput.value.trim();
    if (!apiKey || !query) {
      setStatus("Enter a key and a query.");
      return;
    }
    try {
      sessionStorage.setItem(storageKey, apiKey);
    } catch (_err) {
      /* ignore storage failures */
    }
    setStatus("Searching...");
    resultsEl.replaceChildren();
    try {
      const response = await fetch("/v1/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, numResults: 5, type: "auto" }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setStatus(payload.error || `Request failed (${response.status}).`);
        return;
      }
      renderResults(payload);
    } catch (_err) {
      setStatus("The search request did not complete.");
    }
  });
})();
