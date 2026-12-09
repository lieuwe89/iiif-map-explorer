/// <reference types="vite/client" />

/** Build id; appended to the index URL so a new release never meets an old cached index. */
declare const __BUILD__: string;

/** The Source Config, injected at build time from public/source.json (see vite.config.ts). */
declare const __SOURCE__: import("@ime/interchange").SourceConfig;
