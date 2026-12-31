export const FILM_SHOTS=[
 {center:0,start:0,end:0,color:'#f5ecdf'},
 {center:1,start:1,end:1,color:'#f1e3d0'},
 {center:3,start:2,end:4,color:'#301923'},
 {center:5,start:5,end:5,color:'#eadbc8'},
 {center:6,start:6,end:6,color:'#f7eee2'},
 {center:7,start:7,end:7,color:'#e9d5bd'},
 {center:8,start:8,end:8,color:'#732d3c'},
] as const;
export const FILM_LENGTH=8;
export const clamp=(v:number)=>Math.max(0,Math.min(1,v));
export const smooth=(v:number)=>{v=clamp(v);return v*v*(3-2*v)};
export const step=(a:number,b:number,v:number)=>smooth((v-a)/(b-a));
export function shotAt(position:number){
 const p=Math.max(0,Math.min(FILM_LENGTH,position));
 return FILM_SHOTS.findIndex((s,i)=>p>=s.start-.50&&(i===FILM_SHOTS.length-1||p<s.end+.50));
}
export function shotFrame(p:number,index:number){
 const s=FILM_SHOTS[index];
 const delta=p<s.start?s.start-p:p>s.end?p-s.end:0;
 const direction=p<s.start?1:p>s.end?-1:0;
 // Cross-fade through a real, persistent stationery world.
 const opacity=1-step(.22,.50,delta);
 const travel=step(.12,.52,delta);
 return {opacity,travel,direction,journey:clamp((p-2)/2)};
}
