export type Point = [number,number];
export type Gesture =
  | {kind:"click"|"double"|"right"|"move"; at:Point}
  | {kind:"drag"; at:Point; to:Point}
  | {kind:"type"; text:string}
  | {kind:"key"; key:string}
  | {kind:"scroll"; up:boolean};

export const desktopKeys=["Tab","Enter","Escape","Backspace","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown","Home","End","Space"];
export function point(p:unknown):p is Point {
  return Array.isArray(p) && p.length===2 && p.every(n=>Number.isInteger(n)&&n>=0&&n<=1000);
}
export function checked(g:Gesture):Gesture {
  switch(g.kind){
    case "type":
      if(typeof g.text==="string" && /^[^\p{C}\p{Zl}\p{Zp}]{1,120}$/u.test(g.text)) return {kind:"type",text:g.text};
      break;
    case "key": if(desktopKeys.includes(g.key)) return {kind:"key",key:g.key}; break;
    case "scroll": if(typeof g.up==="boolean") return {kind:"scroll",up:g.up}; break;
    case "drag": if(point(g.at)&&point(g.to)) return {kind:"drag",at:g.at,to:g.to}; break;
    case "click": case "double": case "right": case "move":
      if(point(g.at)) return {kind:g.kind,at:g.at};
  }
  throw Error("Invalid gesture");
}
export function describe(g:Gesture) {
  switch(g.kind) {
    case "type": return "Type " + JSON.stringify(g.text);
    case "key": return "Press " + g.key;
    case "scroll": return g.up ? "Scroll up" : "Scroll down";
    default: return g.kind+" at "+g.at.join(", ")+(g.kind==="drag"?" to "+g.to.join(", "):"");
  }
}
