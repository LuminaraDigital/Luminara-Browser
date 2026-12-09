import type { WebContents } from "electron";

export function verifySplashAndLogo(shell: WebContents): Promise<boolean> {
  return shell.executeJavaScript(`(async () => {
    const waitFor = async (selector) => {
      for (let i = 0; i < 60; i++) {
        const el = document.querySelector(selector);
        if (el) return el;
        await new Promise((r) => setTimeout(r, 25));
      }
      return null;
    };
    const splash = await waitFor('.lum-splash[role="dialog"][aria-modal="true"]');
    const splashLogo = splash?.querySelector('.lum-logo');
    const splashImg = splash?.querySelector('.lum-logo-img');
    if (!splash || !splashLogo || !splashImg?.complete || splashImg.naturalWidth <= 0) return false;
    splashLogo.focus();
    splashLogo.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    splashLogo.click();
    await new Promise((r) => setTimeout(r, 50));
    if (!document.querySelector('.lum-splash')) return false;
    const enterBtn = await waitFor('.lum-splash-hint');
    enterBtn?.click();
    for (let i = 0; i < 30 && document.querySelector('.lum-splash'); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (document.querySelector('.lum-splash')) return false;
    const heroLogo = document.querySelector('.lum-logo--hero');
    if (!heroLogo) return false;
    const hr = heroLogo.getBoundingClientRect();
    heroLogo.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true,
      clientX: hr.left + hr.width * 0.85,
      clientY: hr.top + hr.height * 0.2
    }));
    const tilt = heroLogo.style.getPropertyValue('--tilt-x');
    return Boolean(tilt && tilt !== '0deg');
  })()`);
}
