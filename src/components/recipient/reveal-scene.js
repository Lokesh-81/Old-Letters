import * as THREE from 'three';

// Only an unprinted sheet is rendered on the GPU. Letter content remains in the verified DOM.
export function createRecipientReveal(canvas, onReady) {
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference:'low-power' }); }
  catch { return () => {}; }
  const scene=new THREE.Scene();
  const camera=new THREE.PerspectiveCamera(35,1,.1,30); camera.position.set(0,0,6.8);
  renderer.setClearColor(0x000000,0); renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,1.5));
  const root=new THREE.Group(); scene.add(root);
  const material=new THREE.MeshStandardMaterial({color:0xf9f3e7,roughness:.95,side:THREE.DoubleSide});
  const geometry=new THREE.PlaneGeometry(2.15,.98,1,1);
  const middle=new THREE.Mesh(geometry,material);root.add(middle);
  const upper=new THREE.Group();upper.position.y=.49;
  const top=new THREE.Mesh(geometry,material);top.position.y=.49;upper.add(top);root.add(upper);
  const lower=new THREE.Group();lower.position.y=-.49;
  const bottom=new THREE.Mesh(geometry,material);bottom.position.y=-.49;lower.add(bottom);root.add(lower);
  const edgeMaterial=new THREE.LineBasicMaterial({color:0xc7b89f,transparent:true,opacity:.55});
  const edgeGeometry=new THREE.EdgesGeometry(geometry);for(const paper of [top,middle,bottom])paper.add(new THREE.LineSegments(edgeGeometry,edgeMaterial));
  scene.add(new THREE.HemisphereLight(0xffffff,0xb7b3a2,2.4));const light=new THREE.DirectionalLight(0xfff8e8,2);light.position.set(-3,4,4);scene.add(light);
  const resize=()=>{const w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight);renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix()};
  const observer=new ResizeObserver(resize);observer.observe(canvas);resize();
  const started=performance.now();let frame=0,disposed=false;
  const ease=x=>1-Math.pow(1-Math.min(1,Math.max(0,x)),3);
  const draw=t=>{if(disposed)return;const ms=t-started;upper.rotation.x=-Math.PI*(1-ease(ms/950));lower.rotation.x=Math.PI*(1-ease((ms-230)/1000));root.rotation.y=-.18*(1-ease(ms/1200));root.rotation.z=.06*(1-ease(ms/1200));renderer.render(scene,camera);if(ms<1450)frame=requestAnimationFrame(draw);};
  try{draw(started);onReady()}catch{renderer.dispose();observer.disconnect();return()=>{}}
  const dispose=()=>{if(disposed)return;disposed=true;cancelAnimationFrame(frame);observer.disconnect();geometry.dispose();edgeGeometry.dispose();material.dispose();edgeMaterial.dispose();renderer.dispose();};
  canvas.addEventListener('webglcontextlost',dispose,{once:true});
  return()=>{canvas.removeEventListener('webglcontextlost',dispose);dispose()};
}
