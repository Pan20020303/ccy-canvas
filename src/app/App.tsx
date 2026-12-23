import { Suspense, useEffect } from "react";
import { RouterProvider } from "react-router";
import { Toaster } from "sonner";

import { useCanvasAutosave } from "./canvas-autosave";
import { AuthProvider } from "./auth/AuthProvider";
import { UpdatePrompt } from "./components/UpdatePrompt";
import { router } from "./routes";
import { useStore } from "./store";

/** Mirrors the store theme onto <html> so the globals.css light-theme
 *  overrides apply on EVERY route — this used to live in Navbar, which the
 *  homepage never mounts, so the lanyard pull-switch there flipped the store
 *  without recoloring the page. */
const ThemeSync = () => {
  const theme = useStore((state) => state.theme);
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.classList.toggle("theme-light", theme === "light");
  }, [theme]);
  return null;
};

export default function App() {
  useCanvasAutosave();
  return (
    <AuthProvider>
      <ThemeSync />
      <UpdatePrompt />
      <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-[#16181c] text-neutral-400" role="status">加载中…</div>}>
        <RouterProvider router={router} />
      </Suspense>
      <Toaster
        position="top-center"
        theme="dark"
        toastOptions={{
          style: {
            background: "rgba(20, 22, 27, 0.92)",
            border: "1px solid rgba(255,255,255,0.08)",
            color: "#e5e7eb",
            backdropFilter: "blur(16px)",
          },
        }}
      />
    </AuthProvider>
  );
}
