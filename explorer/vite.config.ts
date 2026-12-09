import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import type { SourceConfig } from "@ime/interchange";

// The Source Config (public/source.json) is written by the Adapter next to the Footprints Index.
// It is read here, at build time: the app gets it as __SOURCE__, index.html gets its head tags.
const file = fileURLToPath(new URL("./public/source.json", import.meta.url));
const FALLBACK: SourceConfig = {
  name: "Maps",
  center: [0, 30],
  zoom: 2,
  years: [1400, new Date().getFullYear()],
  sourceLinkLabel: "View at source",
  site: { url: "", title: "IIIF Map Explorer", description: "Georeferenced historical maps, draped over a modern map." },
};
const source: SourceConfig = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : FALLBACK;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function sourceHead(): Plugin {
  const s = source.site;
  const url = s.url.replace(/\/$/, "");
  const meta = (attr: "name" | "property", key: string, value?: string) =>
    value ? `    <meta ${attr}="${key}" content="${esc(value)}" />\n` : "";
  return {
    name: "source-head",
    transformIndexHtml(html) {
      const head =
        `    <title>${esc(s.title)}</title>\n` +
        meta("name", "description", s.description) +
        meta("name", "author", s.author) +
        meta("property", "og:type", "website") +
        meta("property", "og:site_name", "IIIF Map Explorer") +
        meta("property", "og:locale", s.locale) +
        meta("property", "og:title", s.title) +
        meta("property", "og:description", s.description) +
        (url
          ? meta("property", "og:url", `${url}/`) +
            meta("property", "og:image", `${url}/og-image.jpg`) +
            meta("property", "og:image:alt", s.imageAlt) +
            meta("property", "og:image:width", "1200") +
            meta("property", "og:image:height", "630") +
            meta("name", "twitter:card", "summary_large_image")
          : "");
      return html.replace("<!-- source-head -->\n", head).replace("</head>", `${s.headHtml ? `    ${s.headHtml}\n` : ""}  </head>`);
    },
  };
}

export default defineConfig({
  plugins: [react(), sourceHead()],
  define: { __SOURCE__: JSON.stringify(source), __BUILD__: JSON.stringify(Date.now().toString(36)) },
  server: { port: 5173, strictPort: true },
});
