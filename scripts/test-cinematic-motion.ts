import assert from 'node:assert/strict';
import {FILM_LENGTH,FILM_SHOTS,shotFrame,shotAt} from '../src/components/romance/cinematicMotion';
for(let i=0;i<=FILM_LENGTH*1000;i++){
 const p=i/1000;
 const frames=FILM_SHOTS.map((_,index)=>shotFrame(p,index));
 assert(shotAt(p)>=0&&shotAt(p)<FILM_SHOTS.length);
 assert(frames.every(s=>Number.isFinite(s.opacity)&&s.opacity>=0&&s.opacity<=1));
 assert(frames.filter(s=>s.opacity>.006).length<=1,'Overlapping chapter at '+p);
}
FILM_SHOTS.forEach((shot,i)=>assert.equal(shotFrame(shot.center,i).opacity,1));
assert.equal(shotFrame(2,2).journey,0);assert.equal(shotFrame(4,2).journey,1);
console.log('PASS: 8001 continuous cinematic timeline samples, all chapter holds and journey endpoints.');
