declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim().length > 0
    ? __APP_VERSION__
    : "0.2.0";

export const APP_DISPLAY_VERSION = `v${APP_VERSION}`;
