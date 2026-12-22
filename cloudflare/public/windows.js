async function checkRelease() {
  const status = document.querySelector("#status");
  try {
    const response = await fetch("/api/windows-release");
    if (!response.ok) throw new Error();
    const { tag, pi, url } = await response.json();
    if (!pi) {
      status.textContent = `The Windows release with built-in Pi is awaiting publication. The previous release (${tag}) does not include the new Pi experience.`;
      return;
    }
    status.textContent = "The Chromium browser includes Pi on New Tab and in the side panel. No AI key is needed.";
    const link = document.querySelector("#download");
    link.href = url;
    link.textContent = `Download ${tag} · ZIP`;
    link.hidden = false;
    document.querySelector("#instructions").hidden = false;
  } catch {
    status.textContent = "We couldn’t verify the Windows download. Check GitHub releases or try again in a moment.";
  }
}
checkRelease();
