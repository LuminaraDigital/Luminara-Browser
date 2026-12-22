import type {Gesture,Point} from "../shared/remy-actions";
import type {MachineInput} from "../shared/machine";
import {strokes} from "../shared/pi-desktop";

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
