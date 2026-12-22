const $ = (selector) => document.querySelector(selector);
const paths = {
  back: "M20 12H4m7-7-7 7 7 7",
  forward: "M4 12h16m-7-7 7 7-7 7",
  up: "M12 20V4m-7 7 7-7 7 7",
  down: "M6 9l6 6 6-6",
  reload: "M20 10A8 8 0 1 0 19 16M20 4v6h-6",
  x: "M5 5l14 14M5 19 19 5",
  plus: "M12 4v16M4 12h16",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  home: "M3 10l9-8 9 8v11h-6v-7H9v7H3Z",
  globe:
    "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20",
  star: "M12 2l3 6 7 1-5 5 1.3 7L12 18l-6.3 3L7 14 2 9l7-1Z",
  spark: "M10 4Q10 13 2 13Q10 13 10 22Q10 13 18 13Q10 13 10 4ZM19 2v6m-3-3h6",
  menu: "M12 5v.5M12 12v.5M12 19v.5",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  branch: "M6 3v13m0 0a3 3 0 1 0 .1 0M6 16q12 0 12-8m0 0a3 3 0 1 0-.1 0",
  book: "M12 6Q8 3 2 5v15q6-2 10 1 4-3 10-1V5q-6-2-10 1v15",
  terminal: "M2 4h20v16H2zM6 9l3 3-3 3m6 0h5",
  edit: "M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6m0-10v.5",
  code: "M7 6l-5 6 5 6m10-12 5 6-5 6M14 3l-4 18",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
};
function icon(el, name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const path = document.createElementNS(ns, "path");
  for (const [attr, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": name === "menu" ? 3.5 : 1.8,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": true,
  }))
    svg.setAttribute(attr, value);
  path.setAttribute("d", paths[name]);
  svg.append(path);
  if (!el.textContent && el.title) el.setAttribute("aria-label", el.title);
  el.prepend(svg);
}
document
  .querySelectorAll("[data-icon]")
  .forEach((el) => icon(el, el.dataset.icon));
function element(tag, text = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
function button(text, action) {
  const el = element("button", text);
  el.onclick = action;
  return el;
}

const address = $("#address input"),
  search = $("#search input"),
  draft = $("textarea");
const panel = $("#panel"),
  thread = $("#thread");
const tabs = [];
let current;
function setPanel(open) {
  current.open = open;
  panel.hidden = !open;
  $("#toggle").setAttribute("aria-expanded", String(open));
  if (open) draft.focus();
}
function selectTab(tab) {
  if (current)
    Object.assign(current, {
      address: address.value,
      search: search.value,
      draft: draft.value,
    });
  current = tab;
  address.value = tab.address;
  search.value = tab.search;
  draft.value = tab.draft;
  thread.replaceChildren(...tab.messages);
  thread.scrollTop = thread.scrollHeight;
  setPanel(tab.open);
  renderTabs();
  $("#list").hidePopover();
}
function newTab() {
  const tab = { address: "", search: "", draft: "", open: false, messages: [] };
  tabs.push(tab);
  selectTab(tab);
}
function closeTab(tab) {
  tab.request?.abort();
  const index = tabs.indexOf(tab);
  tabs.splice(index, 1);
  if (!tabs.length) newTab();
  else
    selectTab(
      current === tab ? tabs[Math.min(index, tabs.length - 1)] : current,
    );
}
function renderTabs() {
  $("#tabs").replaceChildren();
  $("#list").replaceChildren();
  for (const tab of tabs) {
    const item = element("div");
    item.className = tab === current ? "tab active" : "tab";
    const title = tab.messages[0]?.textContent.slice(0, 30) || "New tab";
    const choose = button("", () => selectTab(tab));
    const logo = element("img");
    logo.alt = "";
    logo.src = "/icon48.png";
    choose.append(logo, element("span", title));
    choose.setAttribute("aria-pressed", String(tab === current));
    const close = button("", () => closeTab(tab));
    close.title = "Close tab";
    icon(close, "x");
    item.append(choose, close);
    $("#tabs").append(item);
    $("#list").append(button(title, () => selectTab(tab)));
  }
  const active = $(".active");
  $("#tabs").scrollLeft = active.offsetLeft - $("#tabs").offsetLeft;
  $("#chat button").disabled = Boolean(current.request);
  $("#prompts").hidden = !!current.messages.length;
}
$("#add").onclick = () => {
  newTab();
  address.focus();
};
$("#back").onclick = () => history.back();
$("#forward").onclick = () => history.forward();
$("#reload").onclick = () => location.reload();
$("#home").onclick = () => {
  address.value = search.value = "";
  setPanel(false);
  search.focus();
};
$("#toggle").onclick = () => setPanel(panel.hidden);
$("#close").onclick = () => {
  setPanel(false);
  $("#toggle").focus();
};
$("#ask").onclick = () => {
  if (search.value) draft.value = search.value;
  setPanel(true);
};
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    !panel.hidden &&
    !$("dialog").open &&
    !$(":popover-open")
  )
    $("#close").click();
});
newTab();
if (location.hash === "#pi") setPanel(true);

function website(value) {
  const text = value.trim();
  if (!/^(https?:\/\/|[^\s/:]+\.[^\s/:]+|localhost\b)/i.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : "https://" + text);
    if (
      !url.username &&
      !url.password &&
      ["https:", "http:"].includes(url.protocol)
    )
      return url.href;
  } catch {}
  return null;
}
$("#address").onsubmit = $("#search").onsubmit = (event) => {
  event.preventDefault();
  const query = event.target.querySelector("input").value.trim();
  if (query)
    location.assign(
      website(query) ||
        "https://duckduckgo.com/?q=" + encodeURIComponent(query),
    );
};

const prefs = { wallpaper: true, showLinks: true, links: [] };
try {
  Object.assign(prefs, JSON.parse(localStorage.getItem("luminara.start")));
} catch {}
function customize() {
  $("main").classList.toggle("plain", !prefs.wallpaper);
  $("#links").hidden = !prefs.showLinks;
  $("#manage").replaceChildren();
  document.querySelectorAll(".saved").forEach((el) => el.remove());
  prefs.links.forEach(({ name, url }, i) => {
    if (!website(url)) return;
    const link = element("a", name);
    link.href = website(url);
    link.className = "saved";
    icon(link, "globe");
    $("#shortcut").before(link);
    $("#manage").append(
      button("Remove " + name, () => {
        prefs.links.splice(i, 1);
        customize();
      }),
    );
  });
  try {
    localStorage.setItem("luminara.start", JSON.stringify(prefs));
  } catch {}
}
for (const key of ["wallpaper", "showLinks"]) {
  const field = $("#" + key);
  field.checked = prefs[key];
  field.onchange = () => {
    prefs[key] = field.checked;
    customize();
  };
}
customize();
const save = $("#save"),
  dialog = $("dialog");
$("#star").onclick = $("#shortcut").onclick = () => {
  save.reset();
  $("#save small").textContent = "";
  save.elements[1].value = address.value || search.value;
  dialog.showModal();
};
$("#cancel").onclick = () => dialog.close();
save.onsubmit = (event) => {
  event.preventDefault();
  const name = save.elements[0].value.trim(),
    url = website(save.elements[1].value);
  if (!name || !url) {
    $("#save small").textContent = "Enter a name and an HTTP or HTTPS website.";
    return;
  }
  prefs.links.push({ name, url });
  $("#showLinks").checked = prefs.showLinks = true;
  customize();
  dialog.close();
};
$("#export").onclick = () => {
  const a = element("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(prefs.links, null, 2)], {
      type: "application/json",
    }),
  );
  a.download = "luminara-shortcuts.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

$("#clear").onclick = () => {
  current.request?.abort();
  current.messages = [];
  thread.replaceChildren();
  draft.value = "";
  renderTabs();
};
document.querySelectorAll("#prompts button").forEach(
  (b) =>
    (b.onclick = () => {
      draft.value = b.textContent + " ";
      draft.focus();
    }),
);
draft.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#chat").requestSubmit();
  }
};
$("#chat").onsubmit = async (event) => {
  event.preventDefault();
  const tab = current,
    message = draft.value.trim();
  if (!message || tab.request) return;
  const controller = (tab.request = new AbortController());
  const question = element("p", message),
    answer = element("p", "Thinking…");
  question.className = "user";
  tab.messages.push(question, answer);
  thread.append(question, answer);
  draft.value = "";
  renderTabs();
  thread.scrollTop = thread.scrollHeight;
  try {
    const response = await fetch("/api/pi", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message }),
    });
    const data = await response.json();
    if (!response.ok || !data.answer) {
      answer.textContent = data.error || "Pi is unavailable.";
    } else {
      answer.textContent = data.answer;
      if (data.provider) answer.prepend(element("small", data.provider + "\n"));
      for (const query of data.searches || []) {
        const link = element("a", query);
        link.href = "https://duckduckgo.com/?q=" + encodeURIComponent(query);
        link.target = "_blank";
        link.rel = "noreferrer";
        icon(link, "search");
        answer.append(link);
      }
      return;
    }
  } catch {
    if (controller.signal.aborted) return;
    answer.textContent = "Could not reach Pi. Check your connection.";
  } finally {
    delete tab.request;
    if (tab === current) {
      renderTabs();
      thread.scrollTop = thread.scrollHeight;
    }
  }
  // Keep the original message local until the user reviews and submits a search.
  answer.append(
    button("Review as web search", () => {
      search.value = message;
      setPanel(false);
      search.select();
    }),
    button("Restore message", () => {
      draft.value = message;
      draft.focus();
    }),
  );
  if (tab === current) thread.scrollTop = thread.scrollHeight;
};
