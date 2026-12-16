# Machine desktop review · 16 December 2026

## What changed

Opening a file in an offline guest used to require knowing how to focus a canvas, how to leave a boot menu and where the file was mounted. In the Windows test, Enter and the arrows initially appeared to do nothing, with and without acceleration. Sending keys through the QEMU driver changed the selected entry and started boot. The cause of the original UI failure was not isolated.

The existing Machine view now offers a one-click Enter key, arrows and Escape alongside the display. It accepts common keys when a keyboard event lacks a physical code. The user can expand the display, restore activity or choose software boot in setup. Resource limits come from the active profile. Local guidance uses session state and filename extensions. It cannot see the guest screen or verify an operating system. A Windows installer hint is a compatibility suggestion.

## Observed on Windows

QEMU and qemu-img 11.1.0 were installed locally. The existing Debian Live 13.8.0 amd64 LXDE image matched the [Debian digest list](https://cdimage.debian.org/debian-cd/current-live/amd64/iso-hybrid/SHA256SUMS) at test time. Its SHA-256 was `5a46469506fcda6e992585fccf40383f25719f6a9d89264338d5e48f80bdf1b5`. These are external test dependencies. No upstream assets or code were copied or bundled. The backdrop uses the existing Home artwork.

In a separate profile the system image survived relaunch. With WHPX, the on-screen Enter key started Live mode. The LXDE file manager exposed YOUR FILE. LibreOffice displayed the expected marker in read-only mode. A new guest document accepted letters, digits and Enter. Ctrl + Alt released input. Adding 15 minutes, confirming discard and exporting JSON worked. The saved file digest matched the host fixture and the run folder was empty. The receipt's image check compares size and modification time. Software mode reached the boot menu. Other guest systems and software mode through desktop startup remain unverified.

On the final build, Down moved to the second menu entry, Up and Enter started the live guest and the expanded 640 × 480 menu kept its proportions. The final session closed with no attachment selected. Type checking, build, all 19 Machine tests and the Electron smoke suite passed. The UI regression test uses a scripted guest and checks for a changed picture after Enter. The Debian checks used real QEMU.

## Rolling review through 2036

- Keep driver calls behind MachineManager. After engine changes repeat the focus, key, pointer and canvas tests. A missing engine has an installation check. Failed display requests retry visibly. A static boot menu alone cannot prove a crash.
- With a model provider gone or a download site redesigned, local file selection, guidance, controls and receipts still work offline. No site selectors, cloud calls or guest network are needed. Users explicitly select files and start sessions. Never infer approval from a download.
- The profile stores the image path and limits across launches. To migrate, copy machine/profile.json and the trusted image, then select the new location. To reset, remove the profile while closed. Files, activity and receipts belong to the active Space in memory. Closing clears the attachment and removes guest changes. Locked files may require cleanup on restart. Exported JSON includes names and activity and remains until its owner deletes it.
- Before expanding guided actions, require 10 consecutive runs on two guest families with correct input, matching file hashes and zero remaining run directories. Recheck after renderer, driver or guest changes. Retire a hint if its target disappears or it misdirects two of ten trials. Keep decisions and guest input under user control.
