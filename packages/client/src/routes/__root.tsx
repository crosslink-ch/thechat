import { isWeb } from "../platform/environment";
import { useEffect } from "react";
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { AppViewport } from "../components/AppViewport";
import { ConnectionStatus } from "../components/ConnectionStatus";
import { ResponsiveShell } from "../components/ResponsiveShell";
import { useAuthStore } from "../stores/auth";
import { useWebSocketStore } from "../stores/websocket";
import { useWorkspacesStore } from "../stores/workspaces";
import { useNotificationsStore } from "../stores/notifications";
import { useActivityStore } from "../stores/activity";
import { useKeybindings } from "../hooks/useKeybindings";
import { Sidebar } from "../components/Sidebar";
import { ChatHeader } from "../components/ChatHeader";
import { CommandPalette } from "../CommandPalette";
import { AuthModal, AuthOnboarding } from "../components/AuthModal";
import { WorkspaceModal } from "../components/WorkspaceModal";
import { ChannelModal } from "../components/ChannelModal";
import { ChannelDetailsModal } from "../components/ChannelDetailsModal";
import { HermesBotModal } from "../components/HermesBotModal";
import { registerGlobalWsHandlers } from "../lib/ws-global-handlers";
import { createCommands, useCommandsStore } from "../commands";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { Toaster } from "../components/Toast";
import { DeleteMessageDialogHost } from "../components/DeleteMessageDialog";
import { ForwardMessageDialogHost } from "../components/ForwardMessageDialog";
import { useCtrlWheelZoom } from "../hooks/useCtrlWheelZoom";
import { registerSearchNavigator } from "../lib/search-navigation";
import { registerSearchDirectoryInvalidation, useSearchDirectoryStore } from "../stores/search-directory";
import { useRecentLocationsStore } from "../stores/recent-locations";
import { PlatformDialogs, PlatformTitlebar, PlatformUpdateToast, usePlatformLifecycle } from "#platform-shell";

export function RootLayout() {
  const navigate = useNavigate();
  const routeKey = useRouterState({ select: (state) => state.location.href });
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const authLoading = useAuthStore((s) => s.loading);
  const identity = isWeb ? user?.id ?? null : token;
  usePlatformLifecycle(token);

  // Identity, not bearer truthiness: cookie sessions deliberately have no token.
  useEffect(() => {
    if (!identity) return;
    useWebSocketStore.getState().connect(token);
    void useWorkspacesStore.getState().initialize();
    void useNotificationsStore.getState().fetchNotifications();
    return () => {
      useWebSocketStore.getState().disconnect();
      useWorkspacesStore.getState().reset();
      useNotificationsStore.getState().reset();
    };
  }, [identity, token]);

  // Reconcile persisted Activity for both restored bearer and cookie sessions.
  useEffect(() => {
    if (identity) {
      void useActivityStore.getState().fetchActivity();
    } else {
      useActivityStore.getState().reset();
    }
  }, [identity, token]);

  // Global WebSocket event handlers
  useEffect(() => {
    return registerGlobalWsHandlers(navigate);
  }, [navigate]);

  useEffect(() => registerSearchNavigator(navigate), [navigate]);
  useEffect(() => registerSearchDirectoryInvalidation(), []);

  // Recent places are per person; the quick switcher's directory per session.
  useEffect(() => {
    void useRecentLocationsStore.getState().load(user?.id ?? null);
    if (!user) {
      useSearchDirectoryStore.getState().reset();
      return;
    }
    // One small request at sign-in, so the first Ctrl+K is instant.
    void useSearchDirectoryStore.getState().ensure();
  }, [user?.id]);

  // Initialize command registry
  useEffect(() => {
    useCommandsStore.getState().setCommands(user ? createCommands(navigate) : []);
  }, [navigate, user]);

  // Keybindings
  useKeybindings({
    onPermissionAllow: null,
    onPermissionDeny: null,
    onPermissionDenyWithFeedback: null,
    handleRegistryCommands: Boolean(user),
  });
  useCtrlWheelZoom();

  return <RootView key={isWeb ? identity ?? "anonymous" : "desktop"} authLoading={authLoading} authenticated={Boolean(user)} routeKey={routeKey} />;
}

interface RootViewProps {
  authLoading: boolean;
  authenticated: boolean;
  routeKey?: string;
}

export function RootView({ authLoading, authenticated, routeKey = "" }: RootViewProps) {
  return (
    <AppViewport className="relative flex flex-col bg-base">
      <PlatformTitlebar />
      <ConnectionStatus authenticated={authenticated && !authLoading} />
      {authLoading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-[0.929rem] text-text-placeholder">
          Loading...
        </div>
      ) : !authenticated ? (
        <AuthOnboarding />
      ) : (
        <>
          <ResponsiveShell navigation={<Sidebar />} routeKey={routeKey}>
              <ChatHeader />
              <ErrorBoundary name="Route">
                <Outlet />
              </ErrorBoundary>
              <Toaster />
          </ResponsiveShell>
          <CommandPalette />
          <PlatformDialogs />
          <AuthModal />
          <WorkspaceModal />
          <ChannelModal />
          <ChannelDetailsModal />
          <HermesBotModal />
          <DeleteMessageDialogHost />
          <ForwardMessageDialogHost />
        </>
      )}
      <PlatformUpdateToast />
    </AppViewport>
  );
}
