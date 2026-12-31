import {useEffect,useRef} from 'react';
// @ts-expect-error Three.js declarations are not included in this preview.
import * as THREE from 'three';
import {FILM_LENGTH,FILM_SHOTS,shotFrame,shotAt,step,clamp} from './cinematicMotion';

type Point={x:number;y:number;z:number};
type Paper={x:number;y:number;z:number;w:number;h:number;rx:number;ry:number;rz:number;kind:number;shade:number};
/**
 * Old Letters has a continuous, single stationery world: the same perspective
 * camera and viewport stay alive while scroll advances the shots. Projected
 * physical sheets pass the camera during the transitions; the actual HTML
 * content stays native, accessible and interactive in the foreground.
 */
export function ScrollCinema(){
 const canvasRef=useRef<HTMLCanvasElement>(null);
 useEffect(()=>{
 const node=canvasRef.current,parent=node?.parentElement,outer=parent?.parentElement;
 if(!node||!parent||!outer)return;
 const canvas:HTMLCanvasElement=node,stage:HTMLElement=parent,track:HTMLElement=outer;
 const ctx=canvas.getContext('2d');if(!ctx)return;
 const shots=Array.from(stage.querySelectorAll<HTMLElement>(':scope > section'));
 if(shots.length!==FILM_SHOTS.length)return;
 const navbar=document.querySelector<HTMLElement>('.ol-nav');
 const media=matchMedia('(prefers-reduced-motion: reduce)');
 const camera=new THREE.PerspectiveCamera(46,1,.1,90);
 const world=new THREE.Scene(),folio=new THREE.Group();world.add(folio);
 const tmp=new THREE.Vector3(),matrix=new THREE.Matrix4(),q=new THREE.Quaternion(),rot=new THREE.Euler(),scale=new THREE.Vector3(1,1,1),origin=new THREE.Vector3();
 const colors=FILM_SHOTS.map(s=>new THREE.Color(s.color));
 const color=new THREE.Color();
 let W=0,H=0,D=1,nav=0,p=0,goal=0,raf=0,lastTime=0,lastActive=-1,enabled=false,inView=false,navTone='';
 const paper:Paper[]=[];
 // Offset folios along one flowing spatial track. Quiet peripheral detail,
 // not a particle tunnel, random shapes, or another foreground divider.
 for(let i=0;i<25;i++){
  const side=i%2?1:-1,depth=i*1.63;
  paper.push({x:side*(3.1+Math.sin(i*1.53)*1.3),y:Math.cos(i*.92)*2.25,z:1-depth,w:1.42+(i%4)*.18,h:1.05+(i%3)*.28,rx:Math.sin(i*.63)*.25,ry:side*.20,rz:Math.sin(i*2.27)*.22,kind:i%3,shade:i%3===0?0:1});
 }

 const backdrop=(pos:number)=>{
  const active=shotAt(pos);
  // Blend the palette across the same camera journey. The letter's three
  // subchapters share a deep burgundy lighting environment.
  let left=0,right=0,mix=0;
  for(let i=0;i<FILM_SHOTS.length-1;i++){
   const a=FILM_SHOTS[i].end+.21,b=FILM_SHOTS[i+1].start-.21;
   if(pos>=b){left=right=i+1;continue}
   if(pos>a){left=i;right=i+1;mix=step(a,b,pos)}break;
  }
  color.copy(colors[left]).lerp(colors[right],mix);
  const css='#'+color.getHexString();
  stage.style.setProperty('--film-background',css);
  const dark=(active===2||active===6);
  const tone=dark?'dark':'light';
  if(navbar&&inView&&navTone!==tone){navbar.dataset.filmTone=tone;navTone=tone;}
  return {dark,active};
 };
 function drawPolygon(points:Point[],fill:string,stroke?:string,width=1){
  if(points.some(v=>v.z<-.99||v.z>1))return;
  ctx!.beginPath();ctx!.moveTo(points[0].x,points[0].y);
  for(let i=1;i<points.length;i++)ctx!.lineTo(points[i].x,points[i].y);
  ctx!.closePath();ctx!.fillStyle=fill;ctx!.fill();
  if(stroke){ctx!.strokeStyle=stroke;ctx!.lineWidth=width;ctx!.stroke()}
 }
 function renderWorld(pos:number,opacity:number,dark:boolean){
  if(!W||!H)return;
  ctx!.setTransform(D,0,0,D,0,0);ctx!.clearRect(0,0,W,H);
  // One continuous dolly along the correspondence route. Camera easing comes
  // from the scroll position, not separate enter/exit animation triggers.
  camera.position.set(Math.sin(pos*.74)*.75,Math.cos(pos*.91)*.32,6-pos*4.8);
  camera.rotation.set(Math.sin(pos*.68)*.045,Math.cos(pos*.57)*.065,0,'YXZ');
  camera.updateMatrixWorld();world.updateMatrixWorld(true);
  const visible=paper.filter(s=>camera.position.z-s.z>1.4&&camera.position.z-s.z<20).sort((a,b)=>a.z-b.z);
  const project=(x:number,y:number)=>{tmp.set(x,y,0).applyMatrix4(matrix).project(camera);return{x:(tmp.x+1)*W*.5,y:(1-tmp.y)*H*.5,z:tmp.z}};
  for(const s of visible){
   const behind=camera.position.z-s.z;
   const fade=step(1.35,2.5,behind)*(1-step(12.5,20,behind))*opacity;
   if(fade<.003)continue;
   origin.set(s.x,s.y,s.z);rot.set(s.rx,s.ry,s.rz,'YXZ');q.setFromEuler(rot);matrix.compose(origin,q,scale);
   const corners=[project(-s.w/2,-s.h/2),project(s.w/2,-s.h/2),project(s.w/2,s.h/2),project(-s.w/2,s.h/2)];
   if(corners.some(v=>v.z<-.99||v.z>1))continue;
   // Cream paper, burgundy envelope and warm gold ruling, true perspective.
   ctx!.globalAlpha=fade*.85;
   ctx!.save();ctx!.shadowColor=dark?'#1d1015aa':'#65402f55';ctx!.shadowBlur=Math.min(24,W*.013);ctx!.shadowOffsetY=7;
   drawPolygon(corners,s.kind===1?(dark?'#b78b74':'#813749'):(dark?'#edcfac':'#fffaf0'),dark?'#b9956d':'#bda17f',.8);ctx!.restore();
   if(s.kind===1){
    const a=project(-s.w/2,s.h/2),b=project(s.w/2,s.h/2),tip=project(0,-s.h*.09);
    ctx!.globalAlpha=fade*.9;drawPolygon([a,b,tip],dark?'#cba388':'#632638',dark?'#f0c48d':'#a96e69',.8);
    // Fold lines and a small embossed wax seal, projected on the paper.
    ctx!.globalAlpha=fade*.65;
    drawPolygon([project(-s.w/2,-s.h/2),project(-s.w/2,s.h/2),tip],dark?'#a97a6c':'#9d5c65',dark?'#c6a07e':'#aa7c70',.65);
    drawPolygon([project(s.w/2,-s.h/2),project(s.w/2,s.h/2),tip],dark?'#b18a72':'#9a515f',dark?'#c6a07e':'#aa7c70',.65);
    const seal=(radius:number)=>Array.from({length:24},(_,i)=>project(Math.cos(i*Math.PI/12)*radius,-s.h*.09+Math.sin(i*Math.PI/12)*radius));
    ctx!.globalAlpha=fade*.92;drawPolygon(seal(s.h*.09),dark?'#743546':'#8a2f43',dark?'#d0a079':'#c79578',1);ctx!.globalAlpha=fade*.55;drawPolygon(seal(s.h*.064),dark?'#8e4856':'#9c4652',dark?'#c49774':'#c9977b',.65);
   }else{
    ctx!.globalAlpha=fade*.35;
    const border=[project(-s.w*.42,-s.h*.40),project(s.w*.42,-s.h*.40),project(s.w*.42,s.h*.40),project(-s.w*.42,s.h*.40)];
    ctx!.beginPath();ctx!.moveTo(border[0].x,border[0].y);border.slice(1).forEach(v=>ctx!.lineTo(v.x,v.y));ctx!.closePath();ctx!.strokeStyle=dark?'#743746':'#a37858';ctx!.lineWidth=.8;ctx!.stroke();
    if(s.kind===2)for(let j=0;j<5;j++){const a=project(-s.w*.31,s.h*(.18-j*.12)),b=project(s.w*.29,s.h*(.18-j*.12));ctx!.beginPath();ctx!.moveTo(a.x,a.y);ctx!.lineTo(b.x,b.y);ctx!.stroke()}
   }
  }
  ctx!.globalAlpha=1;
 }
 function dimensions(){
  nav=navbar?.offsetHeight??0;
  const shouldEnable=innerWidth>=900&&innerHeight>=660&&!media.matches;
  if(shouldEnable!==enabled){
   enabled=shouldEnable;track.classList.toggle('r-film-enabled',enabled);
   track.dataset.filmActive=String(enabled);
   if(!enabled){for(const el of shots){el.inert=false;el.removeAttribute('aria-hidden');el.style.removeProperty('--shot-alpha');el.style.removeProperty('--shot-y');el.style.removeProperty('--shot-depth');el.style.removeProperty('--shot-visual-y');el.style.removeProperty('--shot-text-y');el.style.removeProperty('--shot-mask');}if(navbar){delete navbar.dataset.filmTone;navbar.style.removeProperty('--nav-film-progress')}ctx!.clearRect(0,0,W,H);}
  }
  if(!enabled)return;
  H=Math.max(1,innerHeight-nav);W=stage.clientWidth;D=Math.min(devicePixelRatio,1.6);
  track.style.setProperty('--film-height',H+'px');track.style.setProperty('--film-nav',nav+'px');
  // ~.86 viewport per beat gives each shot a reading hold while remaining
  // completely driven by natural wheel/touch/keyboard scroll.
  const travel=H*FILM_LENGTH*.86;
  track.style.setProperty('--film-travel',travel+'px');
  track.dataset.filmTravel=String(travel);track.dataset.filmStart=String(window.scrollY+track.getBoundingClientRect().top-nav);
  canvas.width=Math.round(W*D);canvas.height=Math.round(H*D);
  camera.aspect=W/H;camera.updateProjectionMatrix();
  syncTarget();p=goal;paint(p);
 }
 function syncTarget(){
  if(!enabled)return;
  const bounds=track.getBoundingClientRect();
  const travel=Number(track.dataset.filmTravel)||1;
  goal=clamp((nav-bounds.top)/travel)*FILM_LENGTH;
  inView=bounds.bottom>nav&&bounds.top<innerHeight;
  if(!inView&&navbar){delete navbar.dataset.filmTone;navbar.style.removeProperty('--nav-film-progress');navTone=''}
 }
 function paint(pos:number){
  const {active,dark}=backdrop(pos);
  const valley=Math.max(0,1-Math.max(...shots.map((_,i)=>shotFrame(pos,i).opacity)));
  renderWorld(pos,.11+valley*.68,dark);
  shots.forEach((el,i)=>{
   const {opacity,travel,direction,journey}=shotFrame(pos,i);
   const shown=opacity>.006;
   el.style.setProperty('--shot-alpha',String(opacity));
   el.style.setProperty('--shot-y',String(direction*travel*100)+'px');
   el.style.setProperty('--shot-depth',String(-travel*290)+'px');
   el.style.setProperty('--shot-visual-y',String(direction*travel*160)+'px');
   el.style.setProperty('--shot-text-y',String(direction*travel*65)+'px');
   el.style.setProperty('--shot-mask',String(Math.min(1,travel*.72)));
   el.classList.toggle('r-shot-visible',shown);
   const interactive=i===active&&opacity>.62;
   el.inert=!interactive;
   if(interactive)el.removeAttribute('aria-hidden');else el.setAttribute('aria-hidden','true');
   if(i===2)el.dispatchEvent(new CustomEvent('r-film-frame',{detail:journey}));
  });
  if(active!==lastActive){stage.dataset.activeShot=String(active);lastActive=active}
  if(navbar&&inView)navbar.style.setProperty('--nav-film-progress',String(pos/FILM_LENGTH));
 }
 function tick(now:number){
  raf=0;if(!enabled||!inView||document.hidden)return;
  const dt=Math.min(100,Math.max(8,now-(lastTime||now-16)));lastTime=now;
  p+=(goal-p)*(1-Math.exp(-dt/105));if(Math.abs(goal-p)<.0005)p=goal;
  paint(p);
  if(p!==goal)raf=requestAnimationFrame(tick)
 }
 function request(){if(!raf&&enabled&&inView){lastTime=performance.now()-16;raf=requestAnimationFrame(tick)}}
 function scroll(){syncTarget();request()}
 function resize(){dimensions();syncTarget();request()}
 // Preserve working anchors, including footer links and landing CTAs, when
 // chapters occupy the same sticky viewport.
 function seek(el:HTMLElement){
  const i=shots.indexOf(el);if(i<0)return false;
  const start=window.scrollY+track.getBoundingClientRect().top-nav;
  const target=start+(Number(track.dataset.filmTravel)||1)*FILM_SHOTS[i].center/FILM_LENGTH;
  window.scrollTo({top:target,behavior:'smooth'});return true;
 }
 function anchorClick(e:MouseEvent){
  if(!enabled||e.defaultPrevented||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
  const a=(e.target as HTMLElement)?.closest<HTMLAnchorElement>('a[href^="#"]');if(!a)return;
  const id=a.hash.slice(1);const el=shots.find(s=>s.id===id);if(el&&seek(el)){e.preventDefault();e.stopPropagation();history.replaceState(null,'','#'+id)}
 }
 // The original hero's programmatic scrollIntoView still reaches the first
 // shot naturally; other anchors are routed to the corresponding beat.
 addEventListener('scroll',scroll,{passive:true});addEventListener('resize',resize);media.addEventListener('change',resize);document.addEventListener('click',anchorClick,true);document.addEventListener('visibilitychange',scroll);
 const ro=new ResizeObserver(resize);if(navbar)ro.observe(navbar);
 dimensions();scroll();
 return()=>{cancelAnimationFrame(raf);ro.disconnect();removeEventListener('scroll',scroll);removeEventListener('resize',resize);media.removeEventListener('change',resize);document.removeEventListener('click',anchorClick,true);document.removeEventListener('visibilitychange',scroll);track.classList.remove('r-film-enabled');delete track.dataset.filmActive;shots.forEach(el=>{el.inert=false;el.removeAttribute('aria-hidden')});if(navbar){delete navbar.dataset.filmTone;navbar.style.removeProperty('--nav-film-progress')}};
 },[]);
 return <canvas className="r-film-world" ref={canvasRef} aria-hidden="true"/>;
}
