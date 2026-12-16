import {useState} from "react";
import type {Suggestion} from "../../shared/remy";
import type {Point,Gesture} from "../../shared/remy-actions";

export function RemyScreen({image,plan,propose,busy}:{image:string;plan?:Suggestion;propose:(s?:Suggestion)=>void;busy:boolean}){
  const [tool,choose]=useState<"click"|"right"|"double"|"drag"|"move">("click");
  const [start,set]=useState<Point>();
  const [literal,type]=useState("");
  const select=(gesture:Gesture)=>propose({gesture,index:-1,reason:"Selected locally"});
  const p=plan?.gesture;
  const at=plan?.point||(p&&"at" in p?p.at:plan?undefined:start);
  const marker=(pt:Point)=><span style={{left:pt[0]/10+"%",top:pt[1]/10+"%"}}/>;
  return <>
    <div className="remy-screen">
      <img draggable={false} alt="Captured window. Select a point for review." src={"data:image/png;base64,"+image}
        onClick={e=>{
          if(busy)return;
          const b=e.currentTarget.getBoundingClientRect();
          const pt:Point=[Math.round(1000*(e.clientX-b.left)/b.width),Math.round(1000*(e.clientY-b.top)/b.height)];
          if(tool==="drag"){
            if(!start){set(pt);propose();return}
            select({kind:"drag",at:start,to:pt});set(undefined);
          }else select({kind:tool,at:pt});
        }}/>
      {at&&marker(at)}
      {p?.kind==="drag"&&marker(p.to)}
    </div>
    <div className="remy-tools">{(["click","double","right","move","drag"] as const).map(t=>
      <button className="pill" disabled={busy} aria-pressed={tool===t} key={t}
        onClick={()=>{choose(t);set(undefined);propose()}}>{t}</button>)}</div>
    <small>{tool==="drag"?(start?"Select the end of the drag.":"Select the start and end of the drag."):"Select a point on the image to preview the action."} Keys go to the focused control in the window. Never enter secrets.</small>
    <details><summary>Type literal text</summary>
      <textarea aria-label="Text to type" maxLength={120} rows={2} value={literal} disabled={busy}
        onChange={e=>{type(e.target.value);propose()}}/>
      <button className="pill" disabled={busy||!literal||/[\p{C}\p{Zl}\p{Zp}]/u.test(literal)}
        onClick={()=>select({kind:"type",text:literal})}>Review typing</button>
    </details>
  </>;
}
