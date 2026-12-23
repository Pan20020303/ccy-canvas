import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { apiClient, ApiClientError } from "../api/client";
import { listAppProviderConfigs } from "../api/providerConfigs";
import { subscribeRuntimeInvalidation } from "../runtimeInvalidation";
import { useStore, bindStorageToUser } from "../store";

export type AuthUser = {
  id: string;
  email: string;
  name: string;
  role: "admin" | "member";
  avatar?: string;
  username?: string;
  headline?: string;
  bio?: string;
  location?: string;
  socials?: Record<string, string>;
  workspaceSpaces?: Array<{
    id: string;
    name: string;
    type: "personal" | "team";
    role: "owner" | "editor" | "viewer";
  }>;
};

type CreditSummary = {
  daily_quota: number;
  current_balance: number;
  consumed_today: number;
};

type AuthPayload = {
  user: AuthUser;
  credit_summary?: CreditSummary;
};

type AuthContextValue = {
  user: AuthUser | null;
  creditSummary: CreditSummary | null;
  loading: boolean;
  login: (input: { email: string; password: string }) => Promise<AuthUser>;
  registerByInvite: (input: {
    email: string;
    password: string;
    name: string;
    invitationCode?: string;
  }) => Promise<AuthUser>;
  logout: () => Promise<void>;
  refresh: () => Promise<AuthUser | null>;
  updateProfile: (input: Pick<AuthUser, "name"> & Partial<Pick<AuthUser, "avatar" | "username" | "headline" | "bio" | "location" | "socials">>) => Promise<AuthUser>;
  /** Light-weight periodic sync: refreshes user + credit balance ONLY. Unlike
   *  refresh(), it does NOT reload backend models/projects — the full reload
   *  used to run on every 60s poll / tab refocus and REPLACED the live canvas
   *  (resetting to the first project and clearing the undo stack). */
  refreshCredits: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [creditSummary, setCreditSummary] = useState<CreditSummary | null>(null);
  const [loading, setLoading] = useState(true);

  const setBackendModels = useStore((s) => s.setBackendModels);
  const refreshBackendProjects = useStore((s) => s.refreshBackendProjects);
  const owner = useRef("");
  const identity = useRef(0);
  const latestCreditRequest = useRef(0);

  const loadBackendModels = useCallback(async () => {
    const current = identity.current;
    try {
      const configs = await listAppProviderConfigs();
      if (identity.current === current) setBackendModels(configs);
    } catch { /* not authenticated or unavailable */ }
  }, [setBackendModels]);

  const bindAccount = useCallback(async (data: AuthPayload | null, request: number) => {
    if (request !== identity.current) return null;
    const id = data?.user.id ?? "";
    owner.current = id;
    await bindStorageToUser(id);
    if (request !== identity.current) return null;
    setUser(data?.user ?? null);
    setCreditSummary(data?.credit_summary ?? null);
    setLoading(false);
    // Warm only metadata. The route or explicit open action chooses a canvas.
    if (id) void Promise.allSettled([loadBackendModels(), refreshBackendProjects()]);
    return data?.user ?? null;
  }, [loadBackendModels, refreshBackendProjects]);

  const refresh = useCallback(async () => {
    const request = ++identity.current;
    try {
      const data = await apiClient.get<AuthPayload>("/api/auth/me");
      return await bindAccount(data, request);
    } catch {
      return bindAccount(null, request);
    }
  }, [bindAccount]);

  const refreshCredits = useCallback(async () => {
    const request = identity.current;
    const creditRequest = ++latestCreditRequest.current;
    const valid = () => request === identity.current && creditRequest === latestCreditRequest.current;
    try {
      const data = await apiClient.get<AuthPayload>("/api/auth/me");
      if (!valid()) return;
      if (data.user.id !== owner.current) {
        await bindAccount(data, ++identity.current);
        return;
      }
      setUser(data.user);
      setCreditSummary(data.credit_summary ?? null);
    } catch (error) {
      if (valid() && error instanceof ApiClientError && error.status === 401) {
        await bindAccount(null, ++identity.current);
      }
    }
  }, [bindAccount]);

  useEffect(() => {
    void refresh();
    return () => { identity.current++; };
  }, [refresh]);

  const activeUserId = user?.id;
  useEffect(() => {
    if (!activeUserId) return;

    const syncVisibleState = () => {
      if (document.visibilityState !== "visible") return;
      void refreshCredits();
      void loadBackendModels();
    };

    window.addEventListener("focus", syncVisibleState);
    window.addEventListener("pageshow", syncVisibleState);
    document.addEventListener("visibilitychange", syncVisibleState);

    const creditTimer = window.setInterval(() => { void refreshCredits(); }, 30_000);
    const modelTimer = window.setInterval(() => { void loadBackendModels(); }, 30_000);
    const unsubscribeInvalidation = subscribeRuntimeInvalidation((message) => {
      if (message.targetUserId && message.targetUserId !== activeUserId) return;
      if (message.scopes.includes("credits") || message.scopes.includes("identity")) {
        void refreshCredits();
      }
      if (message.scopes.includes("models")) {
        void loadBackendModels();
      }
    });

    return () => {
      window.removeEventListener("focus", syncVisibleState);
      window.removeEventListener("pageshow", syncVisibleState);
      document.removeEventListener("visibilitychange", syncVisibleState);
      window.clearInterval(creditTimer);
      window.clearInterval(modelTimer);
      unsubscribeInvalidation();
    };
  }, [activeUserId, loadBackendModels, refreshCredits]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      creditSummary,
      loading,
      async login(input) {
        const request = ++identity.current;
        const data = await apiClient.post<AuthPayload>("/api/auth/login", input);
        const authenticated = await bindAccount(data, request);
        if (!authenticated) throw new Error("登录状态已变更，请重试。");
        return authenticated;
      },
      async registerByInvite(input) {
        const request = ++identity.current;
        const data = await apiClient.post<AuthPayload>("/api/auth/register", {
          email: input.email,
          password: input.password,
          name: input.name,
          invitation_code: input.invitationCode?.trim() ?? "",
        });
        const authenticated = await bindAccount(data, request);
        if (!authenticated) throw new Error("登录状态已变更，请重试。");
        return authenticated;
      },
      async logout() {
        const request = ++identity.current;
        await apiClient.post("/api/auth/logout");
        if (request === identity.current) await bindAccount(null, ++identity.current);
      },
      refresh,
      async updateProfile(input) {
        const request = identity.current;
        const data = await apiClient.patch<{ user: AuthUser }>("/api/auth/profile", input);
        if (request !== identity.current || data.user.id !== owner.current) throw new Error("登录状态已变更，请重试。");
        setUser(data.user);
        return data.user;
      },
      refreshCredits,
    }),
    [creditSummary, bindAccount, loading, refresh, refreshCredits, user],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
