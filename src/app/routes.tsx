import { createBrowserRouter, Navigate } from "react-router";
import { lazy, Suspense } from "react";
import './components/canvas-surfaces.css';

import { useAuth } from "./auth/AuthProvider";
import { ProtectedRoute } from "./auth/ProtectedRoute";
const AdminCreditLedgerPage = lazy(() => import('./components/admin/AdminCreditLedgerPage').then(module => ({ default: module.AdminCreditLedgerPage })));
const AdminAnnouncementsPage = lazy(() => import('./components/admin/AdminAnnouncementsPage').then(module => ({ default: module.AdminAnnouncementsPage })));
const AdminInvitationsPage = lazy(() => import('./components/admin/AdminInvitationsPage').then(module => ({ default: module.AdminInvitationsPage })));
const AdminLogsPage = lazy(() => import('./components/admin/AdminLogsPage').then(module => ({ default: module.AdminLogsPage })));
const AdminMembersPage = lazy(() => import('./components/admin/AdminMembersPage').then(module => ({ default: module.AdminMembersPage })));
const AdminStoragePage = lazy(() => import('./components/admin/AdminStoragePage').then(module => ({ default: module.AdminStoragePage })));
const AdminResourcesPage = lazy(() => import('./components/admin/AdminResourcesPage').then(module => ({ default: module.AdminResourcesPage })));
const AdminModelCatalogPage = lazy(() => import('./components/admin/AdminModelCatalogPage').then(module => ({ default: module.AdminModelCatalogPage })));
const AdminOverviewPage = lazy(() => import('./components/admin/AdminOverviewPage').then(module => ({ default: module.AdminOverviewPage })));
const AdminAgentRunsPage = lazy(() => import('./components/admin/AdminAgentRunsPage').then(module => ({ default: module.AdminAgentRunsPage })));
const AdminPromptTemplatesPage = lazy(() => import('./components/admin/AdminPromptTemplatesPage').then(module => ({ default: module.AdminPromptTemplatesPage })));
const HomePage = lazy(() => import('./components/HomePage').then(module => ({ default: module.HomePage })));
import { LoginPage } from "./components/LoginPage";
import { RegisterPage } from "./components/RegisterPage";
import { useStore } from "./store";

const Workspace = lazy(() => import("./Workspace").then(module => ({ default: module.Workspace })));

const OneClickFilm = lazy(() => import('./components/film/OneClickFilm').then(module => ({ default: module.OneClickFilm })));
const FilmPage = () => <Suspense fallback={<div className="flex h-screen items-center justify-center bg-[#1c1f20] text-neutral-400">正在打开一键成片…</div>}><OneClickFilm /></Suspense>;

const HomeRedirect = () => {
  const { loading, user } = useAuth();
  const language = useStore((state) => state.language);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#16181c] text-neutral-400">
        {language === "zh" ? "加载中..." : "Loading..."}
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  // 项目创建 / 切换在首页完成，画布从首页进入。管理员保留原来的直达管理端。
  return <Navigate to={user.role === "admin" ? "/admin" : "/home"} replace />;
};

export const router = createBrowserRouter([
  ...(import.meta.env.DEV ? [
    {
      path: "/__preview/home",
      Component: HomePage,
    },
    {
      path: "/__preview/film",
      Component: FilmPage,
    },
    {
      path: "/__preview/automation",
      Component: () => <Navigate to="/home?view=tryon" replace />,
    },
  ] : []),
  {
    path: "/",
    Component: HomeRedirect,
  },
  {
    path: "/login",
    Component: LoginPage,
  },
  {
    path: "/register",
    Component: RegisterPage,
  },
  {
    path: "/home",
    Component: () => (
      <ProtectedRoute>
        <HomePage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/studio/film/:projectId?",
    Component: () => <ProtectedRoute><FilmPage /></ProtectedRoute>,
  },
  {
    path: "/app",
    Component: () => (
      <ProtectedRoute>
        <Workspace />
      </ProtectedRoute>
    ),
  },
  {
    path: "/automation",
    Component: () => (
      <ProtectedRoute>
        <Navigate to="/app" replace />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminModelCatalogPage panel="model-service" />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/agents",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminModelCatalogPage panel="agent-config" />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/prompts",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminModelCatalogPage panel="prompt-manage" />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/overview",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminOverviewPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/members",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminMembersPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/storage",
    Component: () => <ProtectedRoute requireRole="admin"><AdminStoragePage /></ProtectedRoute>,
  },
  {
    path: "/admin/resources",
    Component: () => <ProtectedRoute requireRole="admin"><AdminResourcesPage /></ProtectedRoute>,
  },
  {
    path: "/admin/credits",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminCreditLedgerPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/invitations",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminInvitationsPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/announcements",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminAnnouncementsPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/skills",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminModelCatalogPage panel="skill-management" />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/memory",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminModelCatalogPage panel="memory-config" />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/agent-runs",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminAgentRunsPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/prompt-templates",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminPromptTemplatesPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/admin/logs",
    Component: () => (
      <ProtectedRoute requireRole="admin">
        <AdminLogsPage />
      </ProtectedRoute>
    ),
  },
], {
  basename: import.meta.env.VITE_ROUTER_BASENAME || "/",
});
