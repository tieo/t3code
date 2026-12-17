import { EDGE_SWIPE_DP, ZOOM_MAX, ZOOM_MIN } from "./agendaStage.ts";

/**
 * Runs in the mock page. A two finger pinch zooms the page between the stage's bounds; a single
 * finger drag past the page's edge by more than the threshold asks for the neighbouring option.
 * Both report to the app, which decides what to show, and neither picks.
 */
export function mockPageScript(percent: number) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- script source run in the page, not copy
  return `(function(){
var w=window;
if(w.__t3Stage){w.__t3Stage.set(${percent});return;}
var zoom=${percent}/100,base=1,d0=0,x0=0,edge=0;
function send(m){try{w.ReactNativeWebView.postMessage(JSON.stringify(m));}catch(e){}}
function dist(t){return Math.hypot(t[0].screenX-t[1].screenX,t[0].screenY-t[1].screenY);}
function apply(z){zoom=Math.min(${ZOOM_MAX / 100},Math.max(${ZOOM_MIN / 100},z));document.documentElement.style.zoom=zoom;}
w.__t3Stage={set:function(p){apply(p/100);}};
apply(zoom);
addEventListener('touchstart',function(e){
 if(e.touches.length===2){d0=dist(e.touches);base=zoom;}
 else if(e.touches.length===1){x0=e.touches[0].screenX;edge=0;}
},{passive:true});
addEventListener('touchmove',function(e){
 if(e.touches.length===2&&d0>0){e.preventDefault();apply(base*dist(e.touches)/d0);send({t:'zoom',percent:Math.round(zoom*100)});}
},{passive:false});
addEventListener('touchend',function(e){
 if(d0>0&&e.touches.length<2){d0=0;return;}
 if(e.touches.length>0||e.changedTouches.length!==1)return;
 var dx=e.changedTouches[0].screenX-x0,root=document.scrollingElement||document.documentElement;
 var atEnd=root.scrollLeft+w.innerWidth>=root.scrollWidth-1,atStart=root.scrollLeft<=1;
 if(dx<-${EDGE_SWIPE_DP}&&atEnd)send({t:'edge',dir:'next'});
 else if(dx>${EDGE_SWIPE_DP}&&atStart)send({t:'edge',dir:'previous'});
},{passive:true});
})();true;`;
}

export type MockPageMessage =
  | { readonly t: "zoom"; readonly percent: number }
  | { readonly t: "edge"; readonly dir: "next" | "previous" };

/** A message the mock page posted, or null for anything else a page may say. */
export function parseMockPageMessage(data: string): MockPageMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  if (
    message.t === "zoom" &&
    typeof message.percent === "number" &&
    Number.isFinite(message.percent)
  ) {
    return { t: "zoom", percent: message.percent };
  }
  if (message.t === "edge" && (message.dir === "next" || message.dir === "previous")) {
    return { t: "edge", dir: message.dir };
  }
  return null;
}
