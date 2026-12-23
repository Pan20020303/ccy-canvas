import { lazy, Suspense, useEffect, useState } from "react";
import { useStore } from "./store";
import { useCanvasThemeStyle } from "./use-canvas-theme";
import { CanvasGenerationNotifications } from "./components/settings/CanvasPreferencesRuntime";
import { Link } from "react-router";
import { Canvas } from "./components/Canvas";
import { Modals } from "./components/Modals";
import { Navbar } from "./components/Navbar";
import { RunTimer } from "./components/RunTimer";
import { Toolbar } from "./components/Toolbar";

const SettingsModal = lazy(() => import("./components/SettingsModal").then(m => ({ default: m.SettingsModal })));
const AgentRunPanel = lazy(() => import("./components/AgentRunPanel").then(m => ({ default: m.AgentRunPanel })));

// Closing an opened panel must keep the active run and its listeners alive.
// Changing projects tears down that session, including in-flight requests.
function ProjectAgent({ projectId }: { projectId: string }) {
  const open = useStore(state => state.agentPanelOpen);
  const setOpen = useStore(state => state.setAgentPanelOpen);
  const [mounted, setMounted] = useState(open);
  useEffect(() => { if (open) setMounted(true); }, [open]);
  if (!mounted && !open) return null;
  return (
    <Suspense fallback={open ? <div role="status" className="absolute right-6 top-16">正在加载助手…</div> : null}>
      <AgentRunPanel projectId={projectId} open={open} onClose={() => setOpen(false)} />
    </Suspense>
  );
}

export const Workspace = () => {
  const canvasThemeStyle = useCanvasThemeStyle();
  const hydrated = useStore(state => state.canvasHydrated);
  const syncing = useStore(state => state.backendSyncing);
  const error = useStore(state => state.canvasSaveError);
  const load = useStore(state => state.loadBackendProjects);
  const agentPanelOpen = useStore((state) => state.agentPanelOpen);
  const settingsOpen = useStore(state => state.isSettingsOpen);
  const projectScope = useStore((state) => state.activeBackendProjectId || state.activeProjectId);
  // 面板宽度可拖拽调节(AgentRunPanel 左缘手柄),主区 padding 跟随让位。
  // 拖拽期间禁用 padding 过渡 —— 画布实时跟手,不然有 200ms 滞后感。
  const agentPanelWidth = useStore((state) => state.agentPanelWidth);
  const agentPanelResizing = useStore((state) => state.agentPanelResizing);

  useEffect(() => {
    if (!useStore.getState().canvasHydrated) void load();
  }, [load]);

  if (!hydrated && !syncing && error) {
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 bg-[#16181c] text-neutral-200">
        <p>{error}</p>
        <div className="flex gap-5 text-cyan-300">
          <button type="button" onClick={() => void load()}>重新加载</button>
          <Link to="/home">返回首页</Link>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`canvas-workspace relative h-screen w-full overflow-hidden font-sans text-neutral-200 selection:bg-cyan-500/30 ${agentPanelResizing ? "" : "transition-[padding] duration-200 ease-out"}`}
      style={{ ...canvasThemeStyle, paddingRight: agentPanelOpen ? agentPanelWidth : 0 }}
    >
      <Navbar />
      <Toolbar />
      <Canvas />
      <RunTimer />
      <CanvasGenerationNotifications />
      <Modals />
      {settingsOpen && <Suspense fallback={null}><SettingsModal /></Suspense>}
      <ProjectAgent key={projectScope} projectId={projectScope} />
    </div>
  );
};

