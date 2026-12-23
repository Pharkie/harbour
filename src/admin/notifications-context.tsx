import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import type { NotificationsResponse } from "../lib/notifications";
import { useLoad } from "./useLoad";

const NotificationsContext = createContext<ReturnType<typeof useLoad<NotificationsResponse>> | null>(null);

export function NotificationsProvider({ children }: { children: ReactNode }) {
  const state = useLoad<NotificationsResponse>("notifications", "/api/notifications");
  const { reload } = state;
  const { pathname } = useLocation();
  const previousPath = useRef(pathname);
  useEffect(() => {
    // In particular, returning from Resolve duplicates must use its new count.
    if (pathname !== previousPath.current && (pathname === "/notifications" || previousPath.current === "/duplicates")) reload();
    previousPath.current = pathname;
  }, [pathname, reload]);
  useEffect(() => {
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);
  return <NotificationsContext.Provider value={state}>{children}</NotificationsContext.Provider>;
}

export function useNotifications() {
  const context = useContext(NotificationsContext);
  if (!context) throw new Error("Missing NotificationsProvider");
  return context;
}
