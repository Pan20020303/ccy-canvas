import { useEffect, useState, type MutableRefObject } from 'react';
import { ChevronFirst, ChevronLast, Pause, Play, Repeat } from 'lucide-react';
import { bodyTypeOf, type ActorTransform } from './director-actors';
import { CLIP_LABELS, FRAME_RATE, TAKE_LENGTH, canTravel, frameTime, strideSpeed, travelAt, travelOf, travelTo, type Clip, type Motion, type StageClock } from './director-motion';

// Keep partial input such as "-" or "1." local until the change is
// committed. One endpoint change should create one undo step.
function EndCoordinate({ label, value, onCommit }: {
  label: string; value: number; onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return <label className="text-white/70">
    {label}
    <input type="number" step={0.1} value={draft ?? Number(value.toFixed(2))}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setDraft(undefined);
      }}
      onBlur={e => {
        const n = e.target.valueAsNumber;
        if (draft !== undefined && Number.isFinite(n) && n !== Number(value.toFixed(2))) onCommit(n);
        setDraft(undefined);
      }}
      className="w-full rounded border border-white/15 bg-black/30 px-2 py-1 font-mono text-white"/>
  </label>;
}

export function MotionPicker({ clips, actor, onChange, zh, unavailable }: {
  clips: Clip[]; actor: ActorTransform; onChange: (motion?: Motion, yaw?: number) => void; zh: boolean; unavailable: boolean;
}) {
  const value = actor.motion;
  const current = clips.find(c => c.name === value?.clip);
  const travel = travelOf(value);
  const end = travelAt(actor, TAKE_LENGTH);
  const x = actor.position[0] + end.x, z = actor.position[2] + end.z;
  const depth = bodyTypeOf(actor.assetId).widthMul * (actor.scaleXYZ?.[2] ?? actor.scale);
  return <div className="space-y-2 text-[12px] leading-relaxed [&_button]:text-[12px] [&_label]:text-[12px]">
    <p className="text-white/60">{zh ? '行走和跑步可开启直线走位。关节可在姿势中微调。' : 'Walk and run can follow a straight path. Refine joints in Pose.'}</p>
    {!clips.length && <p role="status" className="text-amber-200">{unavailable
      ? (zh ? '模型加载失败，已切换到静态素体。请重新打开导演台重试。' : 'Static fallback active. Reopen the stage to retry.')
      : (zh ? '正在加载骨骼动作…' : 'Loading rig…')}</p>}
    <div className="grid grid-cols-2 gap-1.5">
      {clips.map(({name, duration}) => <button type="button" key={name} aria-pressed={name === value?.clip}
        onClick={() => {
          if (name !== value?.clip) onChange({clip:name, speed:1, loop:duration >= 0.1, offset:0,
            travel: canTravel(name) ? travel : undefined});
        }}
        className="flex items-center justify-between rounded-md border border-white/10 bg-white/5 px-2 py-1 text-white/80 hover:border-violet-300/60 aria-pressed:border-violet-300/70 aria-pressed:bg-violet-400/20">
        {zh ? CLIP_LABELS[name] || name : name}
        <span className="font-mono text-[10px] text-white/50">{duration < 0.1 ? (zh?'定格':'pose') : duration.toFixed(2)+'s'}</span>
      </button>)}
    </div>
    {current && current.duration >= 0.1 && value && <>
      {canTravel(value.clip) && <button type="button"
        className="w-full rounded border border-white/15 px-2 py-1 hover:bg-white/10 aria-pressed:border-violet-300/70 aria-pressed:bg-violet-400/20"
        aria-pressed={!!travel} onClick={() => onChange({...value, travel: travel ? undefined :
          {distance: strideSpeed(value.clip, depth), duration: 1}})}>
        {zh ? '直线走位' : 'Straight path'}
      </button>}
      {travel ? <>
        <div className="grid grid-cols-2 gap-2">
          {(['X', 'Z'] as const).map(axis => <EndCoordinate key={actor.id + axis}
            label={(zh ? '终点 ' : 'End ') + axis} value={axis === 'X' ? x : z}
            onCommit={n => {
              const {distance, yaw} = travelTo(actor, axis === 'X' ? n : x, axis === 'Z' ? n : z);
              if (Number.isFinite(distance)) onChange({...value, travel:{...travel,distance}}, yaw);
            }}
          />)}
        </div>
        <label className="flex items-center justify-between gap-2">{zh ? '到达时间' : 'Arrival'}
          <input className="min-w-0 flex-1 accent-violet-400" type="range" min={0.25} max={TAKE_LENGTH} step={0.25}
            value={travel.duration} onChange={e=>onChange({...value,travel:{...travel,duration:Number(e.target.value)}})}/>
          <span className="font-mono">{travel.duration.toFixed(2)}s</span>
        </label>
        <p className="text-white/60">{travel.distance.toFixed(2)} m · {(travel.distance/travel.duration).toFixed(2)} m/s · {zh ? '到达后定格' : 'Hold on arrival'}</p>
      </> : <label className="flex items-center justify-between gap-2">{zh?'速度':'Speed'}
        <input className="w-28 accent-violet-400" type="range" min={0.25} max={2} step={0.05} value={value.speed}
          onChange={e=>onChange({...value, speed:Number(e.target.value)})}/>
        <span className="w-12 font-mono">{value.speed.toFixed(2)}×</span>
      </label>}
      <label className="flex items-center justify-between gap-2">{zh?'起始偏移':'Offset'}
        <input className="w-28 accent-violet-400" type="range" min={0} max={current.duration} step={0.01} value={value.offset}
          onChange={e=>onChange({...value, offset:Number(e.target.value)})}/>
        <span className="w-12 font-mono">{value.offset.toFixed(2)}s</span>
      </label>
      {!travel && <button type="button" className="flex items-center gap-2 rounded px-2 py-1 text-white/60 aria-pressed:bg-violet-400/20 aria-pressed:text-violet-200"
        aria-pressed={value.loop} onClick={()=>onChange({...value,loop:!value.loop})}>
        <Repeat size={14}/>{value.loop ? (zh?'循环播放':'Loop') : (zh?'播完定格':'Hold last frame')}
      </button>}
    </>}
    {value && <button type="button" className="w-full rounded border border-white/15 py-1.5 hover:bg-white/10" onClick={()=>onChange()}>
      {zh?'恢复手动姿势':'Restore manual pose'}
    </button>}
  </div>;
}

export function DirectorTimeline({ clock, zh, onClose, disabled }: {
  clock: MutableRefObject<StageClock>; zh:boolean; onClose:()=>void; disabled:boolean;
}) {
  const [display, setDisplay] = useState({...clock.current});
  const seek = (seconds: number) => {
    clock.current = {seconds:frameTime(seconds), playing:false};
    setDisplay({...clock.current});
  };
  useEffect(() => {
    const id = window.setInterval(() => {
      const {seconds,playing} = clock.current;
      setDisplay(old => old.seconds === seconds && old.playing === playing ? old : {seconds,playing});
    }, 50);
    return () => window.clearInterval(id);
  }, [clock]);
  return <fieldset disabled={disabled} className="flex min-w-0 items-center gap-3 border-t border-white/10 bg-[#15151b] px-4 py-2 text-xs text-white/80">
    <button type="button" aria-label={zh?'上一帧':'Previous frame'} onClick={()=>seek(clock.current.seconds-1/FRAME_RATE)}><ChevronFirst size={16}/></button>
    <button type="button" className="grid h-7 w-7 place-items-center rounded-full bg-violet-400 text-black" aria-label={display.playing ? (zh?'暂停':'Pause') : (zh?'播放':'Play')}
      onClick={()=>{
        if(clock.current.playing) seek(clock.current.seconds);
        else {
          if(clock.current.seconds>=TAKE_LENGTH) clock.current.seconds=0;
          clock.current.playing=true;
          setDisplay({...clock.current});
        }
      }}>{display.playing ? <Pause size={15}/> : <Play size={15}/>}</button>
    <button type="button" aria-label={zh?'下一帧':'Next frame'} onClick={()=>seek(clock.current.seconds+1/FRAME_RATE)}><ChevronLast size={16}/></button>
    <output className="w-16 font-mono tabular-nums">{frameTime(display.seconds).toFixed(2)} s</output>
    <input type="range" aria-label={zh?'动作时间轴':'Motion timeline'} className="min-w-12 flex-1 accent-violet-400"
      min={0} max={TAKE_LENGTH * FRAME_RATE} step={1} value={Math.round(display.seconds * FRAME_RATE)}
      onChange={e=>seek(Number(e.target.value)/FRAME_RATE)}/>
    <span className="font-mono text-white/50">10 s · 24 fps</span>
    <button type="button" onClick={onClose}>{zh?'收起':'Hide'}</button>
  </fieldset>;
}
