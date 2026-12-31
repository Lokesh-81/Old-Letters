// Scroll-scrubbed timeline. All motions are reversible; sealing occurs only after
// the folded sheet is inside the pocket; extraction begins after the flap opens.
const clamp=(x:number)=>Math.max(0,Math.min(1,x));
const ease=(x:number)=>{x=clamp(x);return x*x*(3-2*x)};
const span=(p:number,a:number,b:number)=>ease((p-a)/(b-a));
const mix=(a:number,b:number,t:number)=>a+(b-a)*t;
export const JOURNEY_STOPS=[.055,.585,.985] as const;
export function journeyMotion(progress:number){
 const p=clamp(progress);
 const bottomFold=span(p,.10,.205)*(1-span(p,.90,.985));
 const topFold=span(p,.205,.305)*(1-span(p,.84,.92));
 const approach=span(p,.305,.38);
 const insert=span(p,.38,.465);
 const close=span(p,.465,.545)*(1-span(p,.675,.755));
 const wax=span(p,.545,.575)*(1-span(p,.625,.675));
 const extract=span(p,.755,.84);
 const present=span(p,.84,.98);
 // The folded sheet moves above the pocket before dropping behind its front.
 // It stays there while the flap closes; the reverse order is used on arrival.
 const sheetY=mix(mix(mix(.95,2.11,approach),-.40,insert),2.11,extract);
 const y=mix(sheetY,.86,present);
 const z=mix(mix(.72,.018,approach),.72,present);
 return {bottomFold,topFold,close,wax,insert,extract,present,y,z,rotation:mix(-.09,0,approach)+present*.055};
}
