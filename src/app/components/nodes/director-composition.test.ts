// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Group, Scene } from 'three';
import { useStore } from '../../store';
import { compositionPreviews } from './director-composition';
import { frameTime, motionTime, readTransform, withoutStageHelpers } from './director-motion';
import type { DirectorStageData } from './DirectorStageNode';

const source = {id:'stage',type:'directorStageNode',position:{x:10,y:40},data:{playhead:0}};
const initial = useStore.getState();
const take: DirectorStageData = {
  status:'done', playhead:1,
  cameras:['a','b'].map(id=>({id,label:id,aspect:'16:9',position:[1,1,4],lookAt:[0,1,0],fov:50})),
  lastCaptures:{a:{image:'/uploads/a',timestamp:1},b:{image:'/uploads/b',timestamp:1}},
};
const previews = compositionPreviews(source,take);
beforeEach(()=>useStore.setState({directorStageNodeId:'stage',nodes:[source],edges:[],undoStack:[],redoStack:[],activeBackendProjectId:null}));
afterEach(()=>useStore.setState(initial,true));
it('commits scene, both cameras and connections as a single undoable edit',()=>{
  const {commitDirectorStage,undoCanvas,redoCanvas}=useStore.getState();
  expect(commitDirectorStage('stage',source.data,take,previews)).toBe(true);
  expect(useStore.getState().nodes.map(n=>n.data.image)).toEqual([undefined,'/uploads/a','/uploads/b']);
  expect(useStore.getState().edges.map(e=>e.target)).toEqual(previews.map(p=>p.id));
  undoCanvas();
  expect(useStore.getState().nodes).toEqual([source]);
  expect(useStore.getState().edges).toEqual([]);
  redoCanvas();
  expect(useStore.getState().nodes).toHaveLength(3);
  expect(useStore.getState().edges).toHaveLength(2);
});
it('rejects partial captures, newer edits and read-only viewers',()=>{
  expect(()=>compositionPreviews(source,{...take,lastCaptures:{}})).toThrow();
  expect(compositionPreviews(source,{...take,status:'idle'})).toEqual([]);
  const {commitDirectorStage}=useStore.getState();
  expect(commitDirectorStage('stage',{playhead:3},take,previews)).toBe(false);
  useStore.setState({activeBackendProjectId:'p',backendProjects:[{id:'p',my_role:'visitor'} as typeof initial.backendProjects[number]]});
  expect(commitDirectorStage('stage',source.data,take,previews)).toBe(false);
  expect(useStore.getState().nodes).toEqual([source]);
});
it('seeks exact frames and samples speed, looping, hold and static pose independently',()=>{
  const clip = {clip:'walk',loop:true,speed:2,offset:0.25};
  expect(frameTime(1.042)).toBe(25/24);
  expect(frameTime(Infinity)).toBe(0);
  expect(motionTime(clip,1,0.75)).toBe(0.75);
  expect(motionTime({...clip,loop:false},1,0.75)).toBe(1);
  expect(motionTime(clip,0.06,0)).toBe(0.06);
});
it('keeps independent XYZ transforms and restores visibility on a failed WebGL capture',()=>{
  const scene = new Scene(), actor=new Group(), gizmo=new Group(), camera=new Group();
  actor.rotation.set(0.1,0.2,0.3); actor.scale.set(2,3,4);
  expect(readTransform(actor)).toMatchObject({rotation:[0.1,0.2,0.3],rotationY:0.2,scale:2,scaleXYZ:[2,3,4]});
  gizmo.name='stage-helper-gizmo'; camera.name='stage-camera-A';camera.visible=false;
  scene.add(actor,gizmo,camera);
  expect(()=>withoutStageHelpers(scene,()=>{
    expect(gizmo.visible).toBe(false);expect(actor.visible).toBe(true);
    throw new Error('context lost');
  })).toThrow('context lost');
  expect(gizmo.visible).toBe(true);expect(camera.visible).toBe(false);
});
