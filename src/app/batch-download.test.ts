import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import JSZip from 'jszip';
import {BatchSizeError,buildDownloadZip,collectDownloadItems,downloadEntryName,type DownloadItem} from './batch-download';
const item=(id:string,kind:DownloadItem['kind']='image'):DownloadItem=>({id,name:'同名.png',kind,url:'/uploads/'+id+'.png'});
beforeEach(()=>vi.stubGlobal('fetch',vi.fn()));
afterEach(()=>vi.unstubAllGlobals());
it('collects uploaded, generated and editor outputs, excluding empty/non-media nodes',()=>{
 const items=collectDownloadItems([
  {id:'a',type:'referenceImageNode',data:{referenceValue:'/uploads/a.jpg',sourceName:'上传.jpg'}},
  {id:'b',type:'videoNode',data:{url:'https://media.test/b.mp4',customTitle:'成片'}},
  {id:'c',type:'referenceAudioNode',data:{url:'/uploads/c.wav'}},
  {id:'d',type:'videoEditorNode',data:{url:'/uploads/d.mp4'}},
  {id:'e',type:'layerEditorNode',data:{url:'/uploads/e.png'}},
  {id:'f',type:'imageNode',data:{status:'generating'}},
  {id:'g',type:'textNode',data:{url:'/uploads/no.png'}},
  {id:'h',type:'imageNode',data:{url:'javascript:alert(1)'}},
 ]);
 expect(items.map(i=>i.id)).toEqual(['a','b','c','d','e']);
 expect(items[0].name).toBe('上传.jpg');expect(items[1].name).toBe('成片');
});
it('sanitizes names, uses actual media MIME extension and avoids duplicate names',()=>{
 const a={...item('a'),name:'../危险:文件.png'};
 expect(downloadEntryName(a,0,'image/jpeg')).toBe('image/001--危险-文件.jpg');
 expect(downloadEntryName(item('b'),1,'image/jpeg')).not.toBe(downloadEntryName(item('a'),0,'image/jpeg'));
});
it('packs original bytes with one proxy layer and reports failed files without URLs',async()=>{
 vi.mocked(fetch).mockImplementation(async input=>{
  if(String(input).includes('bad'))return new Response('denied',{status:403});
  return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/jpeg'}});
 });
 const controller=new AbortController(),progress=vi.fn();
 const a={...item('a'),url:'/api/app/proxy-media?url='+encodeURIComponent('https://media.test/a.jpg')};
 const result=await buildDownloadZip([a,item('bad')],{signal:controller.signal,onProgress:progress});
 expect(result.succeeded).toBe(1);expect(result.failed).toHaveLength(1);
 expect(fetch).toHaveBeenCalledWith('/api/app/proxy-media?url=https%3A%2F%2Fmedia.test%2Fa.jpg',expect.objectContaining({credentials:'include',signal:expect.any(AbortSignal)}));
 const zip=await JSZip.loadAsync(await result.blob!.arrayBuffer());
 expect(await zip.file('image/001-同名.jpg')!.async('uint8array')).toEqual(new Uint8Array([1,2,3]));
 expect(await zip.file('下载失败清单.txt')!.async('string')).toContain('HTTP 403');
 expect(await zip.file('下载失败清单.txt')!.async('string')).not.toContain('/uploads/');
 expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({phase:'zip',percent:100}));
});
it('does not save an HTML error page disguised as a successful download',async()=>{
 vi.mocked(fetch).mockResolvedValue(new Response('<html>login</html>',{headers:{'Content-Type':'text/html'}}));
 const r=await buildDownloadZip([item('a')],{signal:new AbortController().signal,onProgress:()=>{}});
 expect(r.blob).toBeNull();expect(r.failed[0].reason).toContain('不是媒体');
});
it('enforces byte budget for chunked responses with no Content-Length',async()=>{
 vi.mocked(fetch).mockResolvedValue(new Response(new Uint8Array(20),{headers:{'Content-Type':'video/mp4'}}));
 await expect(buildDownloadZip([item('a')],{signal:new AbortController().signal,onProgress:()=>{},maxBytes:10})).rejects.toBeInstanceOf(BatchSizeError);
});
it('cancels in-flight requests and never finishes a ZIP after cancellation',async()=>{
 const abort=new AbortController();
 vi.mocked(fetch).mockImplementation((_input,init)=>new Promise((_resolve,reject)=>{
  init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason));
 }));
 const result=buildDownloadZip([item('a')],{signal:abort.signal,onProgress:()=>{}});
 abort.abort();
 await expect(result).rejects.toMatchObject({name:'AbortError'});
});
it('limits simultaneous media requests to three and rejects oversized selections',async()=>{
 let active=0,peak=0;
 vi.mocked(fetch).mockImplementation(async()=>{
  active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,2));active--;
  return new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/png'}});
 });
 const r=await buildDownloadZip(Array.from({length:12},(_,i)=>item(String(i))),{signal:new AbortController().signal,onProgress:()=>{}});
 expect(r.succeeded).toBe(12);expect(peak).toBe(3);
 await expect(buildDownloadZip(Array.from({length:501},(_,i)=>item(String(i))),{signal:new AbortController().signal,onProgress:()=>{}})).rejects.toThrow('500');
});

it('keeps a progressing file alive beyond two minutes and verifies the zip',async()=>{
 vi.useFakeTimers();
 try{
  const abort=new AbortController();
  let live:AbortSignal|undefined;
  vi.mocked(fetch).mockImplementation(async (_url,init)=>{
   live=init!.signal!;
   return new Response(new ReadableStream({
    start(controller){
     let n=0;
     const timer=setInterval(()=>{
      if(live?.aborted){clearInterval(timer);controller.error(live.reason);return;}
      controller.enqueue(new Uint8Array([++n]));
      if(n===7){clearInterval(timer);controller.close();}
     },20000);
    },
   }),{headers:{'Content-Type':'video/mp4'}});
  });
  const result=buildDownloadZip([item('a','video')],{signal:abort.signal,onProgress:()=>{}});
  await vi.advanceTimersByTimeAsync(130000);
  expect(live?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(11000);
  vi.useRealTimers();
  const zip=await JSZip.loadAsync(await (await result).blob!.arrayBuffer());
  expect(await zip.file('video/001-同名.mp4')!.async('uint8array')).toEqual(new Uint8Array([1,2,3,4,5,6,7]));
 }finally{vi.useRealTimers();}
});

it('retries a truncated range without charging partial bytes twice',async()=>{
 const mb=1024*1024;
 const attempts:string[]=[];
 vi.mocked(fetch).mockImplementation(async (_url,init)=>{
  const headers=init!.headers as Record<string,string>;
  const range=headers.Range;
  const first=range.startsWith('bytes=0-');
  if(!first)expect(headers['If-Range']).toBe('"v1"');
  const failed=!first&&!attempts.includes(range);
  attempts.push(range);
  return new Response(new Uint8Array(first?mb:failed?1:2).fill(first?7:9),{
    status:206,headers:{etag:'"v1"','Content-Type':'image/png',
    'Content-Range':'bytes '+(first?'0-'+(mb-1):mb+'-'+(mb+1))+'/'+(mb+2)},
  });
 });
 const result=await buildDownloadZip([item('a')],{signal:new AbortController().signal,maxBytes:mb+2,onProgress:()=>{}});
 expect(attempts).toHaveLength(3);
 const zip=await JSZip.loadAsync(await result.blob!.arrayBuffer());
 const data=await zip.file('image/001-同名.png')!.async('uint8array');
 expect(data.length).toBe(mb+2);
 expect(data.slice(-3)).toEqual(new Uint8Array([7,9,9]));
});

it('recovers both a transient 503 and truncated first segment within the exact byte budget',async()=>{
 const attempts=new Map<string,number>();
 vi.mocked(fetch).mockImplementation(async url=>{
  const id=String(url).split('/').pop()!;
  const n=(attempts.get(id)??0)+1;
  attempts.set(id,n);
  if(id==='a.png'&&n===1)return new Response(null,{status:503});
  return new Response(new Uint8Array(id==='b.png'&&n===1?[1]:[1,2]),{
    status:206,headers:{'Content-Range':'bytes 0-1/2','Content-Type':'image/png'},
  });
 });
 const result=await buildDownloadZip(['a','b','c'].map(id=>item(id)),{signal:new AbortController().signal,maxBytes:6,onProgress:()=>{}});
 expect(result.failed).toEqual([]);
 expect(Object.fromEntries(attempts)).toEqual({'a.png':2,'b.png':2,'c.png':1});
 const zip=await JSZip.loadAsync(await result.blob!.arrayBuffer(),{checkCRC32:true});
 expect(Object.keys(zip.files)).toHaveLength(3);
});

it('cancels during ZIP work without allocating an array for the entire file',async()=>{
 const abort=new AbortController();
 vi.mocked(fetch).mockImplementation(async()=>new Response(new Uint8Array(4*1024*1024)));
 const read=vi.spyOn(Blob.prototype,'arrayBuffer');
 try{
  await expect(buildDownloadZip([item('a')],{signal:abort.signal,onProgress(p){
   if(p.phase==='zip'&&p.percent>0&&p.percent<100)abort.abort();
  }})).rejects.toMatchObject({name:'AbortError'});
  expect(read).toHaveBeenCalledOnce();
  expect((read.mock.contexts[0] as Blob).size).toBeLessThanOrEqual(256*1024);
 }finally{read.mockRestore();}
});

it('limits repeated transient failures and does not retry a permanent failure',async()=>{
 vi.mocked(fetch).mockImplementation(async url=>new Response(null,{status:String(url).includes('a.png')?503:403}));
 const r=await buildDownloadZip([item('a'),item('b')],{signal:new AbortController().signal,onProgress:()=>{}});
 expect(r.failed).toHaveLength(2);
 expect(fetch).toHaveBeenCalledTimes(4);
 expect(r.blob).toBeNull();
});
