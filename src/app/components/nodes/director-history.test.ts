import { expect, it } from 'vitest';
import { DirectorHistory } from './director-history';

it('undo works at once and coalesces just one gesture, without merging distinct actors',()=>{
  const start = {actors:[{id:'a',scale:1},{id:'b',scale:1}]};
  const history = new DirectorHistory(start);
  const edit = (n:number)=>({actors:[{id:'a',scale:n},start.actors[1]]});
  history.record(edit(1.1),10);
  expect(history.canUndo).toBe(true);
  const final = edit(1.3);
  history.record(final,50);
  const other = {actors:[final.actors[0],{id:'b',scale:2}]};
  history.record(other,51);
  expect(history.undo()).toBe(final);
  expect(history.undo()).toBe(start);
  expect(history.undo()).toBeUndefined();
  expect(history.redo()).toBe(final);
  expect(history.record({...final},55)).toBe(false);
  history.record(edit(2),60);
  expect(history.canRedo).toBe(false);
  expect(history.undo()).toBe(final);
});

it('keeps rapid add/delete operations separate and bounds undo history',()=>{
  const h = new DirectorHistory<{actors:number[]}>({actors:[]});
  for(let i=1;i<=55;i++) h.record({actors:Array(i).fill(1)},i);
  for(let i=54;i>=5;i--)expect(h.undo()?.actors.length).toBe(i);
  expect(h.canUndo).toBe(false);
});
