import { create } from "zustand";
import { togglePalette, closePalette, closePaletteAndRefocus, openPaletteInCommandMode, openMessageSearch } from "./CommandPalette";
import { toggleSidebar } from "./components/Sidebar";
import { openWorkspaceModal } from "./components/WorkspaceModal";
import { openHermesBotModal } from "./components/HermesBotModal";
import { useFontSizeStore } from "./stores/font-size";

export interface Keybinding {
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  prefix?: string;
}

export interface Command {
  id: string;
  label: string;
  /** Other words the command is found by in the palette. */
  keywords?: string[];
  shortcut: string | null;
  keybinding: Keybinding | null;
  hidden?: boolean;
  enabled?: boolean;
  priority?: number;
  execute: () => void;
}

interface CommandsStore {
  globalCommands: Command[];
  scopedCommands: Record<string, Command[]>;
  commands: Command[];
  setCommands: (c: Command[]) => void;
  registerScopedCommands: (ownerId: string, commands: Command[]) => void;
  unregisterScopedCommands: (ownerId: string) => void;
}

function resolveCommands(
  globalCommands: Command[],
  scopedCommands: Record<string, Command[]>,
) {
  const scoped = Object.values(scopedCommands).flat();

  return [
    ...scoped.map((command, index) => ({
      command,
      order: index,
      priority: command.priority ?? 50,
    })),
    ...globalCommands.map((command, index) => ({
      command,
      order: scoped.length + index,
      priority: command.priority ?? 0,
    })),
  ]
    .filter(({ command }) => command.enabled !== false)
    .sort((a, b) => b.priority - a.priority || a.order - b.order)
    .map(({ command }) => command);
}

export const useCommandsStore = create<CommandsStore>()((set) => ({
  globalCommands: [],
  scopedCommands: {},
  commands: [],
  setCommands: (globalCommands) =>
    set((state) => ({
      globalCommands,
      commands: resolveCommands(globalCommands, state.scopedCommands),
    })),
  registerScopedCommands: (ownerId, commands) =>
    set((state) => {
      const scopedCommands = { ...state.scopedCommands, [ownerId]: commands };
      return {
        scopedCommands,
        commands: resolveCommands(state.globalCommands, scopedCommands),
      };
    }),
  unregisterScopedCommands: (ownerId) =>
    set((state) => {
      const { [ownerId]: _removed, ...scopedCommands } = state.scopedCommands;
      return {
        scopedCommands,
        commands: resolveCommands(state.globalCommands, scopedCommands),
      };
    }),
}));

export function createCommands(
  navigate: (opts: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
  }) => void,
): Command[] {
  return [
    {
      id: "toggle-palette",
      label: "Command Palette",
      shortcut: "Ctrl+P",
      keybinding: { key: "p", ctrl: true },
      hidden: true,
      execute: () => {
        togglePalette();
      },
    },
    {
      id: "toggle-palette-alternate",
      label: "Command Palette",
      shortcut: "Ctrl+K",
      keybinding: { key: "k", ctrl: true },
      hidden: true,
      execute: () => {
        togglePalette();
      },
    },
    {
      id: "command-mode",
      label: "Command Mode",
      shortcut: "Ctrl+Shift+P",
      keybinding: { key: "p", ctrl: true, shift: true },
      hidden: true,
      execute: () => {
        openPaletteInCommandMode();
      },
    },
    {
      id: "search-messages",
      label: "Search Messages",
      shortcut: "Ctrl+Shift+F",
      keybinding: { key: "f", ctrl: true, shift: true },
      execute: () => {
        openMessageSearch();
      },
    },
    {
      id: "toggle-sidebar",
      label: "Toggle Sidebar",
      shortcut: null,
      keybinding: null,
      execute: () => {
        toggleSidebar();
        closePaletteAndRefocus();
      },
    },
    {
      id: "create-workspace",
      label: "Create Workspace",
      shortcut: null,
      keybinding: null,
      execute: () => {
        openWorkspaceModal();
        closePalette();
      },
    },
    {
      id: "manage-workspace",
      label: "Manage Workspace",
      shortcut: null,
      keybinding: null,
      execute: () => {
        navigate({ to: "/workspace/manage" });
        closePaletteAndRefocus();
      },
    },
    {
      id: "manage-bots",
      label: "Manage Bots",
      shortcut: null,
      keybinding: null,
      execute: () => {
        navigate({ to: "/bots/manage" });
        closePaletteAndRefocus();
      },
    },
    {
      id: "add-bot",
      label: "Add bot",
      keywords: ["Hermes", "Claude Code", "OpenCode", "agent"],
      shortcut: null,
      keybinding: null,
      execute: () => {
        closePalette();
        openHermesBotModal();
      },
    },
    {
      id: "view-activity",
      label: "View Activity",
      shortcut: null,
      keybinding: null,
      execute: () => {
        navigate({ to: "/activity" });
        closePaletteAndRefocus();
      },
    },
    {
      id: "view-threads",
      label: "View Threads",
      shortcut: null,
      keybinding: null,
      execute: () => {
        navigate({ to: "/threads" });
        closePaletteAndRefocus();
      },
    },
    {
      id: "settings",
      label: "Settings",
      shortcut: "C-x ,",
      keybinding: { prefix: "C-x", key: "," },
      execute: () => {
        navigate({ to: "/settings" });
        closePaletteAndRefocus();
      },
    },
    ...(import.meta.env.DEV
      ? [
          {
            id: "debug-scroll",
            label: "Scroll Debug",
            shortcut: null,
            keybinding: null,
            execute: () => {
              navigate({ to: "/debug/scroll" });
              closePaletteAndRefocus();
            },
          },
          {
            id: "debug-hermes",
            label: "Hermes Debug",
            shortcut: null,
            keybinding: null,
            execute: () => {
              navigate({ to: "/debug/hermes" });
              closePaletteAndRefocus();
            },
          },
        ]
      : []),
    {
      id: "zoom-in",
      label: "Increase Font Size",
      shortcut: "Ctrl+=",
      keybinding: { key: "=", ctrl: true },
      hidden: true,
      execute: () => useFontSizeStore.getState().increase(),
    },
    {
      id: "zoom-out",
      label: "Decrease Font Size",
      shortcut: "Ctrl+-",
      keybinding: { key: "-", ctrl: true },
      hidden: true,
      execute: () => useFontSizeStore.getState().decrease(),
    },
    {
      id: "zoom-reset",
      label: "Reset Font Size",
      shortcut: "Ctrl+0",
      keybinding: { key: "0", ctrl: true },
      hidden: true,
      execute: () => useFontSizeStore.getState().reset(),
    },
  ];
}
