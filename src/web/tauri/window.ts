// Stands in for @tauri-apps/api/window: a browser tab manages itself, so
// window controls do nothing.

const nothing = async () => {};
const unlisten = async () => () => {};

export function getCurrentWindow() {
  return {
    label: "main",
    show: nothing,
    hide: nothing,
    close: nothing,
    destroy: nothing,
    minimize: nothing,
    unminimize: nothing,
    maximize: nothing,
    unmaximize: nothing,
    toggleMaximize: nothing,
    center: nothing,
    setFocus: async () => window.focus(),
    setSize: nothing,
    setPosition: nothing,
    isMaximized: async () => false,
    isMinimized: async () => false,
    isVisible: async () => !document.hidden,
    isFocused: async () => document.hasFocus(),
    outerPosition: async () => new PhysicalPosition(0, 0),
    outerSize: async () => new PhysicalSize(window.innerWidth, window.innerHeight),
    innerSize: async () => new PhysicalSize(window.innerWidth, window.innerHeight),
    onResized: unlisten,
    onMoved: unlisten,
    onCloseRequested: unlisten,
    onFocusChanged: unlisten,
  };
}

export async function availableMonitors(): Promise<never[]> {
  return [];
}

export class PhysicalPosition {
  constructor(
    public x: number,
    public y: number,
  ) {}
}

export class PhysicalSize {
  constructor(
    public width: number,
    public height: number,
  ) {}
}
