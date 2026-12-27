import * as THREE from 'three';
// WebGL only paints the paper surface of the page wipe, never adds decorative objects.
export function createFoldRenderer(canvas){
 let renderer;try{renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:false,powerPreference:'low-power'})}catch{return null}
 renderer.setPixelRatio(Math.min(devicePixelRatio,1.3));renderer.setClearColor(0xfaf9f7,1);
 const scene=new THREE.Scene(),camera=new THREE.OrthographicCamera(-1,1,1,-1,.1,10);camera.position.z=2;
 const uniforms={time:{value:0},sweep:{value:0}};
 const material=new THREE.ShaderMaterial({uniforms,vertexShader:`varying vec2 vUv; void main(){vUv=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,fragmentShader:`varying vec2 vUv;uniform float time;uniform float sweep;void main(){vec3 paper=vec3(.979,.975,.962);float crease=exp(-pow((vUv.x-.68+sin(time*.7)*.09)*10.,2.));float edge=exp(-pow((vUv.x-.96)*15.,2.));float grain=(fract(sin(dot(vUv*1200.,vec2(12.9898,78.233)))*43758.5453)-.5)*.011;vec3 shade=paper-crease*vec3(.031,.040,.037)-edge*vec3(.034,.051,.047)+grain;gl_FragColor=vec4(shade,1.);}`});
 const mesh=new THREE.Mesh(new THREE.PlaneGeometry(2,2,1,1),material);scene.add(mesh);let frame=0,active=false,start=0;
 const resize=()=>{const w=canvas.clientWidth||innerWidth,h=canvas.clientHeight||innerHeight;renderer.setSize(w,h,false)};
 const draw=t=>{if(!active)return;uniforms.time.value=(t-start)/1000;renderer.render(scene,camera);frame=requestAnimationFrame(draw)};
 return {start(){resize();canvas.classList.add('webgl-ready');active=true;start=performance.now();cancelAnimationFrame(frame);frame=requestAnimationFrame(draw)},stop(){active=false;cancelAnimationFrame(frame)},dispose(){active=false;cancelAnimationFrame(frame);mesh.geometry.dispose();material.dispose();renderer.dispose()}};
}
