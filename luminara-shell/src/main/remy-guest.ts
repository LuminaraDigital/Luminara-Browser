import type {Gesture,Point} from "../shared/remy-actions";
import type {MachineInput} from "../shared/machine";
import { nativeImage } from "electron";
import type { MachineFrame } from "../shared/machine";

export function picture({ width, height, rgb }: MachineFrame): string {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    data[j] = rgb[i + 2]; data[j + 1] = rgb[i + 1]; data[j + 2] = rgb[i]; data[j + 3] = 255;
  }
  const image = nativeImage.createFromBitmap(data, { width, height });
  return (width > 1120 ? image.resize({ width: 1120 }) : image).toPNG().toString("base64");
}

export const chord = (...codes: string[]): MachineInput[] => [
  ...codes.map(code => ({ type: "key" as const, code, down: true })),
  ...codes.reverse().map(code => ({ type: "key" as const, code, down: false }))
];

// Physical US layout. Never use the host clipboard or interpolate user text in launcher commands.
export function strokes(text: string): MachineInput[][] {
  const base = "1234567890-=[]\\;',./ ";
  const shifted = "!@#$%^&*()_+{}|:\"<>?";
  const code = ["Digit1","Digit2","Digit3","Digit4","Digit5","Digit6","Digit7","Digit8","Digit9","Digit0",
    "Minus","Equal","BracketLeft","BracketRight","Backslash","Semicolon","Quote","Comma","Period","Slash","Space"];
  return Array.from(text, c => {
    const shift = /[A-Z]/.test(c) || shifted.includes(c);
    const key = /[a-z]/i.test(c) ? "Key" + c.toUpperCase() : code[(shift ? shifted : base).indexOf(c)];
    if (!key) throw Error("Type this text manually. Remy currently uses a US keyboard layout.");
    return shift ? chord("ShiftLeft", key) : chord(key);
  });
}


export function guestInput(g:Gesture):MachineInput[][] {
  const move=([x,y]:Point):MachineInput=>({type:"move",x:x/1000,y:y/1000});
  if(g.kind==="type") return strokes(g.text);
  if(g.kind==="key") return [[{type:"key",code:g.key,down:true},{type:"key",code:g.key,down:false}]];
  if(g.kind==="scroll") return [[{type:"wheel",up:g.up}]];
  const events=[move(g.at)];
  if(g.kind==="move") return [events];
  const button=g.kind==="right"?2:0;
  for(let i=0;i<(g.kind==="double"?2:1);i++){
    events.push({type:"button",button,down:true});
    if(g.kind==="drag") for(let j=1;j<=12;j++)
      events.push(move([g.at[0]+(g.to[0]-g.at[0])*j/12,g.at[1]+(g.to[1]-g.at[1])*j/12]));
    events.push({type:"button",button,down:false});
  }
  return [events];
}
