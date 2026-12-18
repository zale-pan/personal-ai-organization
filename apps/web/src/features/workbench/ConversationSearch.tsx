import { useEffect, useRef, useState } from "react";
import type { Message } from "../../types.ts";
import { CloseIcon } from "../../components/Icons.tsx";
export function ConversationSearch({messages,close}:{messages:Message[];close:()=>void}) {
  const [term,setTerm]=useState("");
  const [index,setIndex]=useState(0);
  const input = useRef<HTMLInputElement>(null);
  const query=term.trim().toLocaleLowerCase();
  const matches=query?messages.filter(m=>m.body.toLocaleLowerCase().includes(query)):[];
  const current=matches[index]?.id;
  useEffect(()=>{input.current?.focus();},[]);
  useEffect(()=>{
    if(!current)return;
    const el=document.querySelector<HTMLElement>('[data-entry-id="msg:'+CSS.escape(current)+'"]');
    el?.classList.add("at-found");
    el?.scrollIntoView({block:"center"});
    return ()=>el?.classList.remove("at-found");
  },[current]);
  const advance=(n:number)=>{if(matches.length)setIndex((index+n+matches.length)%matches.length);};
  return <div className="at-search" role="search" aria-label="搜索当前对话">
    <input className="ctrl" type="search" aria-label="消息关键词" ref={input} placeholder="查找当前对话中的消息" value={term}
      onChange={e=>{setIndex(0);setTerm(e.target.value);}} onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==="Enter"){e.preventDefault();advance(e.shiftKey?-1:1);}
        if(e.key==="Escape"){e.preventDefault();close();}
      }}/>
    <span aria-live="polite">{matches.length?index+1:0}/{matches.length}</span>
    <button type="button" className="btn btn-ghost" disabled={!matches.length} aria-label="上一条匹配消息" onClick={()=>advance(-1)}>↑</button>
    <button type="button" className="btn btn-ghost" disabled={!matches.length} aria-label="下一条匹配消息" onClick={()=>advance(1)}>↓</button>
    <button type="button" className="btn btn-ghost" aria-label="关闭查找" onClick={close}><CloseIcon/></button>
  </div>;
}
