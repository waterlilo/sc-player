/**
 * No-op window, tray and background stubs so sync and social modules can run in a headless Node.js process without
 * touching desktop-only code.
 */
export const send = () => undefined;
export const createMainWindow = () => null;
export const isAppUrl = () => false;
export const readBackground = () => null;
export const saveBackground = () => ({ file: "", type: "image" as const });
export const appIcon = () => ({});
export const showWindow = () => undefined;
