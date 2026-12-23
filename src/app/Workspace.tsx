import { useEffect } from "react";
import { useStore } from "./store";
import { useCanvasThemeStyle } from "./use-canvas-theme";
import { CanvasGenerationNotifications } from "./components/settings/CanvasPreferencesRuntime";
import { Link } from "react-router";
import { AgentRunPanel } from "./components/AgentRunPanel";
import { Canvas } from "./components/Canvas";
import { Modals } from "./components/Modals";
import { Navbar } from "./components/Navbar";
import { RunTimer } from "./components/RunTimer";
import { SettingsModal } from "./components/SettingsModal";
import { Toolbar } from "./components/Toolbar";

export const Workspace = () => {
  const canvasThemeStyle = useCanvasThemeStyle();
  const hydrated = useStore(state => state.canvasHydrated);
  const syncing = useStore(state => state.backendSyncing);
  const error = useStore(state => state.canvasSaveError);
  const load = useStore(state => state.loadBackendProjects);
  const agentPanelOpen = useStore((state) => state.agentPanelOpen);
  const setAgentPanelOpen = useStore((state) => state.setAgentPanelOpen);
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
      <SettingsModal />
      <AgentRunPanel key={projectScope} projectId={projectScope} open={agentPanelOpen} onClose={() => setAgentPanelOpen(false)} />
    </div>
  );
};

