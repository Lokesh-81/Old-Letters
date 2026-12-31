import React,{useEffect,useRef} from 'react';
import {journeyMotion} from './journeyMotion';
// @ts-expect-error Three.js does not ship declarations in this checkout.
import * as THREE from 'three';
const clamp=(x:number)=>Math.max(0,Math.min(1,x));
const ease=(x:number)=>{x=clamp(x);return x*x*(3-2*x)};
const span=(p:number,a:number,b:number)=>ease((p-a)/(b-a));
const mix=(a:number,b:number,t:number)=>a+(b-a)*t;
function texture(color:string,kind:'letter'|'seal'|'plain'|'linen'='plain'){
 const c=document.createElement('canvas');c.width=1024;c.height=1024;const g=c.getContext('2d')!;
 g.fillStyle=color;g.fillRect(0,0,1024,1024);
 let seed=1987;for(let i=0;i<42000;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;const x=seed%1024;seed=(Math.imul(seed,1664525)+1013904223)>>>0;const y=seed%1024;g.fillStyle=i%2?'#28160d0b':'#ffffff16';g.fillRect(x,y,1+i%3,1);}
 if(kind==='linen'){g.strokeStyle='#fff1db16';g.lineWidth=1;for(let i=0;i<1024;i+=7){g.beginPath();g.moveTo(i,0);g.lineTo(i,1024);g.stroke();g.beginPath();g.moveTo(0,i);g.lineTo(1024,i);g.stroke();}}
 if(kind==='letter'){
 g.strokeStyle='#b49a73';g.lineWidth=3;g.strokeRect(39,39,946,946);g.strokeRect(52,52,920,920);
 g.fillStyle='#732d3c';g.font='italic 53px Georgia';g.textAlign='center';g.fillText('Old Letters',512,139);g.font='15px Arial';g.fillText('PERSONAL CORRESPONDENCE',512,174);
 g.beginPath();g.moveTo(342,203);g.lineTo(682,203);g.stroke();
 g.textAlign='left';g.font='italic 62px Georgia';g.fillText('My dearest,',100,305);
 g.fillStyle='#513a31';g.font='34px Georgia';['Some words deserve to travel','slowly. When this reaches you,','I hope it feels like a little piece','of home.'].forEach((line,i)=>g.fillText(line,100,392+i*61));
 g.font='italic 48px Georgia';g.fillText('Always yours,',100,753);g.font='italic 64px Georgia';g.fillText('Alex',100,838);
 }
 if(kind==='seal'){g.strokeStyle='#db9982';g.lineWidth=9;g.beginPath();g.arc(512,512,380,0,Math.PI*2);g.stroke();g.lineWidth=3;g.beginPath();g.arc(512,512,335,0,Math.PI*2);g.stroke();g.fillStyle='#e6b9a0';g.textAlign='center';g.font='italic 310px Georgia';g.fillText('OL',512,615);g.font='34px Georgia';g.fillText('CORRESPONDENCE',512,710);}
 const t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;t.anisotropy=4;return t;
}
export function LetterScene({transition=false,opened=false,progressRef}:{transition?:boolean;opened?:boolean;progressRef?:React.RefObject<number>}) {
 const mount=useRef<HTMLDivElement>(null);
 useEffect(()=>{
 const host=mount.current!;if(!host)return;
 const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
 let renderer:THREE.WebGLRenderer;try{renderer=new THREE.WebGLRenderer({antialias:true,alpha:true,powerPreference:'high-performance'});}catch{return;}
 renderer.setPixelRatio(Math.min(devicePixelRatio,1.7));renderer.setClearColor(0x000000,0);
 renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.05;
 renderer.shadowMap.enabled=!transition;renderer.shadowMap.type=THREE.PCFSoftShadowMap;
 host.appendChild(renderer.domElement);host.classList.add('has-webgl');
 const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(37,1,.1,80);
 const textures:THREE.Texture[]=[],geometries:THREE.BufferGeometry[]=[],materials:THREE.Material[]=[];
 const tex=(...args:Parameters<typeof texture>)=>{const t=texture(...args);textures.push(t);return t;};
 const mat=(color:number,map?:THREE.Texture,roughness=.83,metalness=0)=>{const m=new THREE.MeshStandardMaterial({color,map,roughness,metalness,side:THREE.DoubleSide});materials.push(m);return m;};
 const mesh=(geo:THREE.BufferGeometry,m:THREE.Material|THREE.Material[],parent:THREE.Object3D,x=0,y=0,z=0)=>{geometries.push(geo);const o=new THREE.Mesh(geo,m);o.position.set(x,y,z);o.castShadow=true;o.receiveShadow=true;parent.add(o);return o;};
 const box=(w:number,h:number,d:number,m:THREE.Material|THREE.Material[],parent:THREE.Object3D,x=0,y=0,z=0)=>mesh(new THREE.BoxGeometry(w,h,d),m,parent,x,y,z);
 const ambient=new THREE.HemisphereLight(0xfff6e5,0x351e23,2.2);scene.add(ambient);
 const key=new THREE.DirectionalLight(0xffead2,3.3);key.position.set(-3.2,5,7);key.castShadow=true;key.shadow.mapSize.set(1024,1024);key.shadow.camera.left=-7;key.shadow.camera.right=7;key.shadow.camera.top=6;key.shadow.camera.bottom=-6;key.shadow.bias=-.0004;key.shadow.normalBias=.02;scene.add(key);
 const fill=new THREE.DirectionalLight(0xffc7a9,1.15);fill.position.set(5,-3,6);scene.add(fill);
 const paper=mat(0xffffff,tex('#f1e2c6','letter')),ivory=mat(0xffffff,tex('#e5d2b2')),burgundy=mat(0xffffff,tex('#632336','linen')),flapM=mat(0xffffff,tex('#792d40','linen')),lining=mat(0xffffff,tex('#bb8968','linen')),edge=mat(0x9d7350),gold=mat(0xc4a16a,undefined,.25,.72),wine=mat(0x391824,undefined,.33,.16),wax=mat(0x7a1d35,undefined,.3,.1),sealFace=mat(0xffffff,tex('#8d2942','seal'),.38,.1);
 const item=new THREE.Group();scene.add(item);
 let page:any,letter:any,flap:any,seal:any,pen:any,ribbon:any,desk:any,base:any,topPivot:any,bottomPivot:any;
 if(transition){
 const geo=new THREE.PlaneGeometry(1,1,80,48);page=mesh(geo,ivory,item);
 }else{
 // A full paper desk made of layered bookcloth, letter stock, gilded pen and wax.
 desk=new THREE.Group();scene.add(desk);
 const deskMat=mat(0xffffff,tex('#4f2630','linen'));
 box(21,15,.15,deskMat,desk,0,0,-1.33);
 // stationery on a separate thick folio, tilted in perspective
 const folder=new THREE.Group();folder.rotation.z=.10;desk.add(folder);folder.position.set(-.1,-.25,-.93);
 box(5.8,4.65,.12,mat(0xffffff,tex('#b28e69','linen')),folder);
 box(5.65,4.50,.07,mat(0xffffff,tex('#e2cbb0','linen')),folder,0,0,.10);
 for(let i=0;i<7;i++)box(4.16,3.18,.026,ivory,folder,-.43+i*.027,.22-i*.025,.15+i*.028);
 // Pen, real tapered nib, cap, clip, and polished metal rings.
 pen=new THREE.Group();desk.add(pen);pen.position.set(2.85,-.45,-.45);pen.rotation.set(.08,.14,-.5);
 const cyl=(r1:number,r2:number,h:number,m:THREE.Material,y:number)=>{const a=mesh(new THREE.CylinderGeometry(r1,r2,h,32),m,pen,0,y,0);return a;};
 cyl(.086,.09,1.97,wine,0);cyl(.087,.087,.10,gold,.90);cyl(.092,.092,.08,gold,-.91);cyl(.088,.032,.32,gold,-1.11);cyl(.032,.002,.20,gold,-1.37);cyl(.095,.095,.84,wine,.57);
 const clip=box(.028,.52,.035,gold,pen,.07,.47,.083);clip.rotation.z=.03;
 // Ribbon drapes across lower corner of desk; thin curved 3D strip.
 const ribbonGeo=new THREE.PlaneGeometry(2.7,.22,60,4);const rp=ribbonGeo.attributes.position;
 for(let i=0;i<rp.count;i++){let x=rp.getX(i);rp.setY(i,rp.getY(i)+.25*Math.sin(x*3.4));rp.setZ(i,.14*Math.cos(x*3.9));}rp.needsUpdate=true;ribbonGeo.computeVertexNormals();
 ribbon=mesh(ribbonGeo,mat(0x8f354c,undefined,.64,.09),desk,-1.8,-2.1,-.48);ribbon.rotation.z=-.20;
 // A rigid pocket with a single continuous front and a physically hinged flap.
 base=new THREE.Group();item.add(base);
 box(3.85,2.55,.092,burgundy,base,0,0,-.13);
 box(3.75,2.45,.024,lining,base,0,0,-.069);
 const shapePanel=(points:number[][],m:THREE.Material,parent:THREE.Object3D,z:number)=>{
   const shape=new THREE.Shape();points.forEach(([x,y],i)=>i?shape.lineTo(x,y):shape.moveTo(x,y));shape.closePath();
   const g=new THREE.ShapeGeometry(shape);
   const pos=g.attributes.position,uv=g.attributes.uv;for(let i=0;i<pos.count;i++)uv.setXY(i,(pos.getX(i)+1.925)/3.85,(pos.getY(i)+1.51)/3.02);
   uv.needsUpdate=true;return mesh(g,m,parent,0,0,z);
 };
 // Mouth is a true V-shaped opening; the pocket remains in front of the folded paper.
 shapePanel([[-1.925,-1.275],[1.925,-1.275],[1.925,1.275],[0,-.12],[-1.925,1.275]],burgundy,base,.155);
 shapePanel([[-1.925,-1.275],[1.925,-1.275],[0,.055]],flapM,base,.175);
 // Fine straight relief seams: no curved overshooting line crossing the opening.
 const seam=(a:number[],b:number[],parent:THREE.Object3D,m:THREE.Material,r=.006)=>{
   const from=new THREE.Vector3(...a),to=new THREE.Vector3(...b);
   const rod=mesh(new THREE.CylinderGeometry(r,r,from.distanceTo(to),8),m,parent);
   rod.position.copy(from.clone().add(to).multiplyScalar(.5));rod.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0),to.clone().sub(from).normalize());return rod;
 };
 seam([-1.88,-1.24,.183],[0,.055,.183],base,edge);
 seam([0,.055,.183],[1.88,-1.24,.183],base,edge);
 flap=new THREE.Group();flap.position.set(0,1.275,.216);item.add(flap);
 // The same triangle has one outward wine-red face and one inward lining face.
 // Face culling, rather than two intersecting triangles, avoids see-through artifacts.
 const flapFront=mat(0xffffff,tex('#792d40','linen'));flapFront.side=THREE.FrontSide;
 const flapBack=mat(0xffffff,tex('#b88c72','linen'));flapBack.side=THREE.BackSide;
 const outline=[[-1.92,0],[0,-1.56],[1.92,0]];
 shapePanel(outline,flapFront,flap,.012);
 shapePanel(outline,flapBack,flap,-.012);
 seam([-1.91,0,.012],[0,-1.56,.012],flap,edge,.005);
 seam([0,-1.56,.012],[1.91,0,.012],flap,edge,.005);
 seam([-1.91,0,-.012],[0,-1.56,-.012],flap,edge,.005);
 seam([0,-1.56,-.012],[1.91,0,-.012],flap,edge,.005);

 seal=new THREE.Group();item.add(seal);
 const waxShape=new THREE.Shape();for(let i=0;i<=100;i++){const t=i/100*Math.PI*2,r=.34+.013*Math.sin(t*9)+.008*Math.cos(t*14);const x=r*Math.cos(t),y=r*Math.sin(t);i?waxShape.lineTo(x,y):waxShape.moveTo(x,y);}
 mesh(new THREE.ExtrudeGeometry(waxShape,{depth:.075,bevelEnabled:true,bevelSegments:3,steps:1,bevelSize:.025,bevelThickness:.023,curveSegments:30}),wax,seal);
 const disc=mesh(new THREE.CircleGeometry(.275,64),sealFace,seal,0,0,.107);
 mesh(new THREE.TorusGeometry(.284,.009,8,64),gold,seal,0,0,.115);
 // Three rigid paper panels, each with the correct UV slice of the same
 // printed front. The reverse is unprinted: text can never show backwards.
 letter=new THREE.Group();item.add(letter);
 paper.side=THREE.FrontSide;
 const paperBack=mat(0xffffff,tex('#efe2c9'));paperBack.side=THREE.BackSide;
 const panelHeight=4.20/3;
 const makePanel=(index:number,parent:THREE.Object3D,y:number)=>{
   const g=new THREE.PlaneGeometry(3.44,panelHeight,1,1),uv=g.attributes.uv;
   for(let i=0;i<uv.count;i++)uv.setY(i,(uv.getY(i)+index)/3);
   uv.needsUpdate=true;
   mesh(g,paper,parent,0,y,.002);
   mesh(g.clone(),paperBack,parent,0,y,-.002);
 };
 makePanel(1,letter,0);
 bottomPivot=new THREE.Group();bottomPivot.position.y=-panelHeight/2;letter.add(bottomPivot);
 makePanel(0,bottomPivot,-panelHeight/2);
 topPivot=new THREE.Group();topPivot.position.y=panelHeight/2;letter.add(topPivot);
 makePanel(2,topPivot,panelHeight/2);

 }
 let visible=true,raf=0,progress=transition?0:0.02,mouseX=0,mouseY=0,lastT=0,aspect=1;
 const ro=new ResizeObserver(()=>{const w=host.clientWidth,h=host.clientHeight;if(!w||!h)return;aspect=w/h;camera.aspect=aspect;camera.updateProjectionMatrix();renderer.setSize(w,h,false);});ro.observe(host);
 const io=new IntersectionObserver(([e])=>{visible=e.isIntersecting},{rootMargin:'80px'});io.observe(host);
 const pointer=(e:PointerEvent)=>{const r=host.getBoundingClientRect();mouseX=(e.clientX-r.left)/Math.max(1,r.width)-.5;mouseY=(e.clientY-r.top)/Math.max(1,r.height)-.5;};
 const reset=()=>{mouseX=0;mouseY=0};host.addEventListener('pointermove',pointer);host.addEventListener('pointerleave',reset);
 const start=performance.now();
 function tick(t:number){
 raf=requestAnimationFrame(tick);if((!visible||host.closest(".r-film-enabled section:not(.r-shot-visible)"))&&!transition)return;if(t-lastT<25&&!transition)return;lastT=t;
 if(transition){
 const a=clamp((t-start)/950);camera.position.set(0,0,5);camera.lookAt(0,0,0);
 const w=2*5*Math.tan(THREE.MathUtils.degToRad(37/2))*aspect,h=w/aspect;
 page.scale.set(w*1.22,h*1.22,1);const p=page.geometry.attributes.position;
 for(let i=0;i<p.count;i++){const x=p.getX(i),y=p.getY(i);p.setZ(i,.58*Math.sin((x+.5)*Math.PI)*Math.sin(a*Math.PI)+.20*Math.sin(y*4+a*7));}p.needsUpdate=true;page.geometry.computeVertexNormals();
 const tr=a<.5?ease(a*2):ease((a-.5)*2);
 item.position.x=(a<.5?mix(-w*1.25,0,tr):mix(0,w*1.25,tr));item.rotation.y=(a<.5?mix(.65,0,tr):mix(0,-.65,tr));item.rotation.z=.065*Math.sin(a*Math.PI);
 }else{
 const goal=opened?1:(progressRef?.current??.5);progress=reduced?goal:mix(progress,goal,.12);const p=progress;
 const motion=journeyMotion(p),pull=motion.present;
 item.position.set(.10+Math.sin(p*Math.PI)*.18,-.18,-.25);
 item.rotation.set(mix(-.13,.13,span(p,.0,.55))-.29*pull,.27*Math.sin(p*4.1)-.13,.10*Math.cos(p*3.4)-.06);
 // Open to the rear-facing lining; close to a single opaque outer face.
 flap.position.z=mix(-.055,.216,motion.close);flap.rotation.x=-Math.PI*.99*(1-motion.close);
 bottomPivot.rotation.x=-Math.PI*motion.bottomFold;
 bottomPivot.position.z=.024*motion.bottomFold;
 topPivot.rotation.x=Math.PI*motion.topFold;
 topPivot.position.z=.057*motion.topFold;
 letter.position.set(mix(-.34,0,span(p,.305,.38))+pull*.18,motion.y,motion.z);
 letter.rotation.z=motion.rotation;
 seal.visible=motion.wax>.001;seal.scale.setScalar(Math.max(.001,motion.wax));seal.position.set(0,-.23,.24+Math.sin((1-motion.wax)*Math.PI)*.28);
 // Wide dramatic orbit and dolly independent from object animation.
 const dist=aspect<.95?10.7:9.0;
 camera.position.set(mix(-2.55,2.0,span(p,.05,.50))-3.05*pull+mouseX*.20,mix(3.1,-1.1,span(p,.02,.55))+1.68*pull-mouseY*.15,dist-1.2*span(p,.35,.55)+.95*Math.max(motion.extract,pull));
 camera.lookAt(0,.54+.76*motion.extract*(1-.35*pull),0);
 pen.rotation.z=-.5+.12*span(p,.07,.25);
 }
 renderer.render(scene,camera);
 }
 raf=requestAnimationFrame(tick);
 return()=>{cancelAnimationFrame(raf);ro.disconnect();io.disconnect();host.removeEventListener('pointermove',pointer);host.removeEventListener('pointerleave',reset);geometries.forEach(g=>g.dispose());materials.forEach(m=>m.dispose());textures.forEach(t=>t.dispose());renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove();host.classList.remove('has-webgl');};
 },[transition,opened,progressRef]);
 return <div ref={mount} className={'romance-gl '+(transition?'romance-gl-transition':'')} aria-label={transition?undefined:'Three-dimensional letter folding, sealing and opening sequence'}>{!transition&&<div className="r-cinema-fallback"><img className="romance-gl-fallback" src="/stationery/romance-still.webp" alt="Burgundy wax-sealed letter and paper on a writing desk"/><div className="r-fallback-letter" aria-hidden="true"><div className="r-fallback-letter-border"><small>OLD LETTERS</small><b>My dearest,</b><p>Some words deserve to travel slowly. When this reaches you, I hope it feels like a little piece of home.</p><i>Always yours,</i><em>Alex</em></div></div></div>}</div>;
}
