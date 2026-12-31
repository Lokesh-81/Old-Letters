import React,{useEffect,useRef,useState} from 'react';
// @ts-expect-error Three.js does not ship declarations in this checkout.
import * as THREE from 'three';
import {ChevronLeft,ChevronRight,ArrowUpRight} from 'lucide-react';
import type {LetterTemplate} from '../../types/letter';
import {AtelierPaper} from '../atelier/AtelierPaper';
import {atelierDesigns} from '../atelier/designs';
const artMap:Record<string,number>={'monogram':1,'celestial':2,'manuscript':3,'rose-card':4,'love-folio':5,'quiet-note':6,'gratitude':7,'celebration':8,'honours':9,'growth':10,'farewell':11,'editorial':12,'aerogram':13,'typed':14,'notebook':16,'postcard':15,'memory-print':11,'specimen':16,'ticket':12,'wildflower':16,'classified':3,'future':11};
const hues:Record<string,[string,string]>={'celestial':['#162e38','#f6e6bd'],'love-folio':['#732d3c','#f3e7d3'],'classified':['#302c29','#f2dbb8'],'notebook':['#b4a38b','#392b25'],'aerogram':['#e8dac4','#8b3e43'],'celebration':['#e8c8c5','#753b47'],'future':['#d8dfcc','#304f48'],'rose-card':['#e8c9c5','#6f2a3a'],'ticket':['#d2b390','#493329']};
function cardTexture(t:LetterTemplate,img:HTMLImageElement|null){
 const c=document.createElement('canvas');c.width=700;c.height=940;const g=c.getContext('2d')!;const d=atelierDesigns[t.id]||atelierDesigns['ivory-classic'];const [paper,ink]=hues[d[0]]||['#f1e5d0','#594137'];
 g.fillStyle=paper;g.fillRect(0,0,700,940);g.strokeStyle=d[0]==='celestial'||d[0]==='love-folio'?'#c3a575':'#b89c72';g.lineWidth=2;g.strokeRect(20,20,660,900);g.strokeRect(30,30,640,880);
 const n=(artMap[d[0]]||1)-1;
 if(img?.complete&&img.naturalWidth){const unitX=img.naturalWidth/4,unitY=img.naturalHeight/4;g.save();g.globalAlpha=d[0]==='love-folio'?.9:1;g.drawImage(img,(n%4)*unitX,Math.floor(n/4)*unitY,unitX,unitY,44,44,612,300);g.restore();}
 else{g.fillStyle='#b79b78';g.fillRect(44,44,612,300);}
 g.fillStyle=ink;g.textAlign='center';g.font='28px Georgia';g.fillText('OLD LETTERS',350,400);
 g.font='italic 44px Georgia';const title=d[4];const titleWords=title.split(' ');let line='',y=468;for(const w of titleWords){const nline=line?line+' '+w:w;if(g.measureText(nline).width>590){g.fillText(line,350,y);line=w;y+=48;}else line=nline;}if(line){g.fillText(line,350,y);y+=68;}
 g.textAlign='left';g.font='italic 34px Georgia';g.fillText(d[1],65,y);y+=55;g.font='28px Georgia';line='';for(const w of d[2].split(' ')){const nline=line?line+' '+w:w;if(g.measureText(nline).width>570){g.fillText(line,65,y);line=w;y+=39;}else line=nline;}if(line){g.fillText(line,65,y);y+=48;}
 g.font='italic 30px Georgia';g.fillText(d[3],65,Math.min(y+12,845));g.fillText('Alex',65,Math.min(y+58,886));
 const texture=new THREE.CanvasTexture(c);texture.colorSpace=THREE.SRGBColorSpace;return texture;
}
export function StationeryCarousel({templates,onSelect}:{templates:LetterTemplate[];onSelect:(t:LetterTemplate)=>void}){
 const [active,setActive]=useState(0);const ignoreClick=useRef(0);const activeRef=useRef(0),host=useRef<HTMLDivElement>(null),drag=useRef<{x:number,id:number}|null>(null);
 const update=(n:number)=>{const m=(n+templates.length)%templates.length;activeRef.current=m;setActive(m)};
 const move=(by:number)=>update(activeRef.current+by);
 useEffect(()=>{
 const el=host.current!;if(!el||!templates.length)return;let renderer:THREE.WebGLRenderer;
 try{renderer=new THREE.WebGLRenderer({antialias:true,alpha:true,powerPreference:'low-power'});}catch{return;}
 renderer.setClearColor(0x000000,0);renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.setPixelRatio(Math.min(devicePixelRatio,1.5));
 renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.12;el.appendChild(renderer.domElement);el.classList.add('has-webgl');
 const scene=new THREE.Scene();const camera=new THREE.PerspectiveCamera(31,1,.1,100);camera.position.set(0,.15,10.1);
 const hemi=new THREE.HemisphereLight(0xfff9e7,0x4c312a,2.8);scene.add(hemi);const key=new THREE.DirectionalLight(0xffe9cf,2.6);key.position.set(-3,5,7);scene.add(key);
 const edge=new THREE.MeshStandardMaterial({color:0xc7ac89,roughness:.85}),back=new THREE.MeshStandardMaterial({color:0xd9c6a9,roughness:.9});
 const geo=new THREE.BoxGeometry(2.12,2.85,.055);
 const cards=templates.map((t,i)=>{const tex=cardTexture(t,null);const mat=new THREE.MeshStandardMaterial({map:tex,roughness:.93});const m=new THREE.Mesh(geo,[edge,edge,edge,edge,mat,back]);m.userData.index=i;scene.add(m);return {m,mat,tex};});
 const atlas=new Image();let disposed=false;atlas.onload=()=>{if(disposed)return;cards.forEach((c,i)=>{c.tex.dispose();c.tex=cardTexture(templates[i],atlas);c.mat.map=c.tex;c.mat.needsUpdate=true;});};atlas.src='/stationery/art-atlas.webp';
 let raf=0,visible=true,angle=0,aspect=1;const ro=new ResizeObserver(()=>{const w=el.clientWidth,h=el.clientHeight;if(w&&h){aspect=w/h;camera.aspect=aspect;camera.updateProjectionMatrix();renderer.setSize(w,h,false);camera.position.z=aspect<1.3?10.6:8.3;}});ro.observe(el);
 const io=new IntersectionObserver(([e])=>{visible=e.isIntersecting});io.observe(el);const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
 const ray=new THREE.Raycaster();const coords=new THREE.Vector2();
 const click=(e:MouseEvent)=>{if(Date.now()<ignoreClick.current)return;const r=el.getBoundingClientRect();coords.set((e.clientX-r.left)/r.width*2-1,-(e.clientY-r.top)/r.height*2+1);ray.setFromCamera(coords,camera);const hit=ray.intersectObjects(cards.map(c=>c.m).filter(m=>m.visible))[0];if(hit)update(hit.object.userData.index);};
 el.addEventListener('click',click);
 const loop=()=>{raf=requestAnimationFrame(loop);if(!visible||el.closest(".r-film-enabled section:not(.r-shot-visible)"))return;let target=activeRef.current;let delta=target-angle;while(delta>templates.length/2)delta-=templates.length;while(delta<-templates.length/2)delta+=templates.length;angle+=delta*(reduce?1:.095);
 cards.forEach(({m},i)=>{let offset=i-angle;while(offset>templates.length/2)offset-=templates.length;while(offset<-templates.length/2)offset+=templates.length;const ab=Math.abs(offset);m.visible=ab<3.25;const spacing=aspect<1.4?1.35:1.68;const theta=offset*.44;m.position.set(Math.sin(theta)*spacing*2.15,-.13*ab,-.85*ab);m.rotation.set(-.04,.66*Math.sin(theta),-.045*offset);const s=1-.09*Math.min(ab,3);m.scale.setScalar(s);});camera.lookAt(0,0,0);renderer.render(scene,camera);};loop();
 return()=>{disposed=true;cancelAnimationFrame(raf);ro.disconnect();io.disconnect();el.removeEventListener('click',click);cards.forEach(c=>{c.tex.dispose();c.mat.dispose()});geo.dispose();edge.dispose();back.dispose();renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove();el.classList.remove('has-webgl');};
 },[templates]);
 const t=templates[active]||templates[0];const prev=templates[(active-1+templates.length)%templates.length],next=templates[(active+1)%templates.length];if(!t)return null;
 return <div className="r-carousel"><div className="r-carousel-stage" ref={host} onPointerDown={e=>{drag.current={x:e.clientX,id:e.pointerId}}} onPointerUp={e=>{if(drag.current&&Math.abs(e.clientX-drag.current.x)>45){ignoreClick.current=Date.now()+250;move(e.clientX<drag.current.x?1:-1)}drag.current=null}}><div className="r-carousel-fallback"><button className="r-fallback-card r-fallback-prev" onClick={()=>move(-1)} aria-label={'Preview '+prev.name}><AtelierPaper template={prev} mini/></button><div className="r-fallback-card r-fallback-center" key={t.id}><AtelierPaper template={t} mini/></div><button className="r-fallback-card r-fallback-next" onClick={()=>move(1)} aria-label={'Preview '+next.name}><AtelierPaper template={next} mini/></button></div></div><div className="r-carousel-controls"><button aria-label="Previous stationery" className="r-gallery-arrow" onClick={()=>move(-1)}><ChevronLeft size={23}/></button><div className="r-carousel-info" aria-live="polite"><span>{String(active+1).padStart(2,'0')} / {templates.length}</span><h3>{t.name}</h3><p>{t.category}</p></div><button aria-label="Next stationery" className="r-gallery-arrow" onClick={()=>move(1)}><ChevronRight size={23}/></button></div><div className="r-carousel-action"><button className="r-button" onClick={()=>onSelect(t)}>Write on this stationery <ArrowUpRight size={18}/></button></div></div>;
}
