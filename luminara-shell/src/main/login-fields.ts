import { ipcRenderer } from "electron";
import type { Login } from "./logins";

function fields(form: HTMLFormElement | null) {
  if (!(form instanceof HTMLFormElement) || !form.isConnected || location.protocol !== "https:" ||
      !window.isSecureContext || window.top !== window || !(typeof form.action === "string") ||
      new URL(form.action, location.href).origin !== location.origin) return;
  const inputs = Array.from(document.querySelectorAll("input")).filter(input => input.form === form);
  const passwords = inputs.filter(input => input.type === "password");
  const eligible = (input: HTMLInputElement) =>
    !input.matches(":disabled") && !input.readOnly && input.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  if (passwords.length !== 1 || !eligible(passwords[0]) ||
      /new-password|one-time-code/.test(passwords[0].autocomplete)) return;
  const users = inputs.filter(input => ["email", "text", "tel"].includes(input.type) &&
    !/one-time-code|cc-/.test(input.autocomplete) && eligible(input));
  if (users.length === 1) return { user: users[0], pass: passwords[0] };
}

let selected: HTMLInputElement | null = null;
let choice: { id: string; user: HTMLInputElement; pass: HTMLInputElement } | undefined;
document.addEventListener("click", event => {
  if (!event.isTrusted) return;
  choice = undefined;
  if (event.button !== 0 || !(event.target instanceof HTMLInputElement)) return;
  const pair = fields(event.target.form);
  if (!pair || (pair.user !== event.target && pair.pass !== event.target)) return;
  choice = { ...pair, id: crypto.randomUUID() };
  ipcRenderer.send("login:choose", location.origin, choice.id);
}, true);
const edited = new WeakSet<HTMLInputElement>();
document.addEventListener("contextmenu", event => {
  if (event.isTrusted) selected = event.target instanceof HTMLInputElement ? event.target : null;
}, true);
document.addEventListener("input", event => {
  if (event.isTrusted) choice = undefined;
  if (event.isTrusted && event.target instanceof HTMLInputElement && event.target.type === "password") {
    edited.add(event.target);
  }
}, true);

function offer(pair: ReturnType<typeof fields>) {
  if (!pair?.user.value.trim() || !pair.pass.value) return false;
  ipcRenderer.send("login:offer", location.origin, { username: pair.user.value, password: pair.pass.value });
  return true;
}

document.addEventListener("submit", event => {
  if (!event.isTrusted || !navigator.userActivation.isActive || !(event.target instanceof HTMLFormElement)) return;
  const pair = fields(event.target);
  if (pair && edited.delete(pair.pass)) offer(pair);
}, true);

function selectedFields(origin: string) {
  if (location.origin !== origin || !selected) return;
  const pair = fields(selected.form);
  if (pair?.pass === selected) return pair;
}

ipcRenderer.on("login:save", (_, origin: string) => {
  if (!offer(selectedFields(origin))) ipcRenderer.send("login:result", false);
});

ipcRenderer.on("login:fill", (_, origin: string, login: Login, request?: string) => {
  const pair = request ? fields(choice?.user.form ?? null) : selectedFields(origin);
  if (request && (origin !== location.origin || choice?.id !== request ||
      choice.user !== pair?.user || choice.pass !== pair?.pass)) return;
  choice = undefined;
  if (!pair) return ipcRenderer.send("login:result", false);
  const { user, pass } = pair;
  user.value = login.username;
  pass.value = login.password;
  edited.delete(pass);
  for (const input of [user, pass]) {
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  ipcRenderer.send("login:result", user.value === login.username && pass.value === login.password);
});
