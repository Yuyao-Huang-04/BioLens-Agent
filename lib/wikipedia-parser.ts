import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { toSimplifiedChinese } from "./zh-simplify";
import type { WikipediaLanguage } from "./wikipedia";

type Node = DefaultTreeAdapterMap["node"];
export type WikiSection = { id: string; title: string; depth: number; anchor: string; text: string };
const ignored = new Set(["style","script","template","noscript","nav","figure","iframe","svg","form","button","audio","video","link","input"]);
const blocks = new Set(["p","li","ul","ol","dl","dt","dd","div","blockquote","tr","table","br","section","caption"]);
const noise = /(?:^|\s)(?:mw-editsection|mw-cite-backlink|mw-references-wrap|references|reference|navbox|infobox|sidebar|metadata|noprint|toc|hatnote|ambox|thumb|mw-empty-elt|sistersitebox)(?:\s|$)/;
const tidy = (text:string) => text.replace(/[^\S\n]+/g," ").replace(/ *\n[ \n]*/g,"\n").trim();

// Heading boundaries are structural. No subject, language or heading-name allowlist.
export function splitArticle(html:string, language:WikipediaLanguage) {
  const root=parseFragment(html);
  const sections:WikiSection[]=[];
  const intro:WikiSection={id:"0",title:"导言",depth:0,anchor:"",text:""};
  let current=intro, nodes=0;
  function walk(node:Node, depth:number, heading?:WikiSection) {
    if(++nodes>140000 || depth>150) throw Error("article_complexity");
    if(node.nodeName==="#text" && "value" in node){
      if(heading) heading.title+=node.value;
      else current.text+=node.value.replace(/\s+/g," ");
      return;
    }
    if(!("childNodes" in node))return;
    const tag="tagName" in node?node.tagName:"";
    const attr=(key:string)=>"attrs" in node?node.attrs.find(a=>a.name===key)?.value:undefined;
    if(ignored.has(tag)||noise.test(attr("class")??"")||attr("hidden")!==undefined||
      attr("aria-hidden")==="true"||attr("role")==="navigation"||/display\s*:\s*none/i.test(attr("style")??""))return;
    if(!heading&&/^h[1-6]$/.test(tag)){
      current={id:String(sections.length+1),title:"",depth:Number(tag[1]),anchor:attr("id")??"",text:""};
      sections.push(current);
      heading=current;
    }
    if(heading&&!heading.anchor)heading.anchor=attr("id")??"";
    if(!heading&&blocks.has(tag))current.text+="\n";
    for(const child of node.childNodes)walk(child,depth+1,heading);
    if(!heading&&blocks.has(tag))current.text+="\n";
    if(!heading&&(tag==="td"||tag==="th"))current.text+=" | ";
  }
  walk(root,0);
  const clean=(s:string)=>language==="zh"?toSimplifiedChinese(tidy(s)):tidy(s);
  intro.text=clean(intro.text);
  // Keep parent and child bodies disjoint. Empty parents remain visible as hierarchy.
  for(const s of sections){
    s.title=clean(s.title).slice(0,160);
    s.text=clean(s.text);
    s.anchor=s.anchor.slice(0,250);
  }
  if(intro.text.length>1200||(!sections.length&&intro.text))sections.unshift(intro);
  return {lead:intro.text.slice(0,1200),sections:sections.filter(s=>s.title)};
}
