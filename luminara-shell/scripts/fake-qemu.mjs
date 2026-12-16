// Scripted stand-in for QEMU: speaks QMP on stdio and draws a plain test card. Test use only.
import fs from "node:fs";

const args = process.argv.slice(2);
const mode = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR + "/../../fake-mode") ? fs.readFileSync(process.env.TMPDIR + "/../../fake-mode", "utf8") : "";
if (mode === "refuse") { console.error("qemu: could not open image"); process.exit(1); }
if (mode === "no-accel" && !args.includes("tcg")) { console.error("qemu: no accelerator"); process.exit(1); }
fs.writeFileSync(process.env.TMPDIR + "/../../fake-launch.json", JSON.stringify({ pid: process.pid, args, env: Object.keys(process.env) }));

const W = 1024, H = 768;
let x = W / 2, y = H / 2, keys = 0;
function picture() {
  const raw = Buffer.alloc(W * 3 * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = (r * W + c) * 3;
    const window = c > 90 && c < 90 + 420 && r > 90 && r < 90 + 280;
    const second = c > 420 && c < 930 && r > 300 && r < 660;
    let rgb = [38 + (r >> 5), 64 + (r >> 4), 78 + (r >> 4)];
    if (window) rgb = r < 118 ? [214, 218, 214] : [250, 250, 247];
    if (second) rgb = r < 328 ? [198, 210, 206] : [24, 30, 33];
    if (second && r > 350 && r < 350 + 14 * Math.min(18, 3 + keys) && (r - 350) % 14 < 6 && c > 440 && c < 440 + 90 + ((r * 37) % 260)) rgb = [142, 196, 176];
    if (r > 728) rgb = [22, 27, 30];
    if (Math.abs(c - x) < 7 && Math.abs(r - y) < 7) rgb = [255, 255, 255];
    raw[i] = rgb[0]; raw[i + 1] = rgb[1]; raw[i + 2] = rgb[2];
  }
  return Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`), raw]);
}

const say = value => process.stdout.write(JSON.stringify(value) + "\r\n");
// Like QEMU on Windows, goes deaf if a command arrives before the last reply.
let buffer = "", busy = false, deaf = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", text => {
  buffer += text;
  const lines = buffer.split("\n"); buffer = lines.pop();
  for (const line of lines) {
    if (busy || deaf) { deaf = true; continue; }
    const { execute, arguments: a, id } = JSON.parse(line);
    if (execute === "quit" && mode === "hang") continue;
    if (execute === "screendump") fs.writeFileSync(a.filename, picture());
    if (execute === "input-send-event") for (const e of a.events) {
      if (e.type === "abs") { if (e.data.axis === "x") x = e.data.value / 32767 * W; else y = e.data.value / 32767 * H; }
      if (e.type === "key" && e.data.down) keys++;
      if (e.type === "key" && e.data.down && e.data.key.data === "f12") process.exit(0);
    }
    busy = true;
    setTimeout(() => { busy = false; say({ return: {}, id }); if (execute === "quit") process.exit(0); }, 2);
  }
});
say({ QMP: { version: {}, capabilities: [] } });
