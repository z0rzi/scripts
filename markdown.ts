#!/usr/bin/env bun

import { $ } from "bun";
import fs from "fs";
import MarkdownIt from "markdown-it";
import hljs from "highlight.js";
import http from "http";
import path from "path";

const CURSOR_MARKER = "<!-- @cursor@ -->";

const md = new MarkdownIt({
  html: true,
  // breaks: true, // Convert '\n' in paragraphs into <br>
  linkify: true, // Autoconvert URL-like text to links
  highlight: function (str, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try {
        return hljs.highlight(str, { language: lang }).value;
      } catch (__) {}
    }

    return ""; // use external default escaping
  },
});

// ```mermaid fences become <pre class="mermaid"> blocks rendered client-side
const defaultFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  if (token.info.trim().split(/\s+/)[0] !== "mermaid") {
    return defaultFence(tokens, idx, options, env, self);
  }
  // The cursor marker must not end up inside the diagram source
  let content = token.content;
  let marker = "";
  if (content.includes(CURSOR_MARKER)) {
    content = content.replace(CURSOR_MARKER, "");
    marker = CURSOR_MARKER;
  }
  return `<pre class="mermaid">${md.utils.escapeHtml(content)}</pre>${marker}\n`;
};

const MERMAID_PATH = path.join(
  import.meta.dir,
  "node_modules/mermaid/dist/mermaid.min.js"
);

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const markdownFile = path.resolve(process.argv[2]);

const css = `
html {
    height: 100%;
}
html, body {
    font-family: sans;
    color: #000000bf;
    background: #f3f3f3;
    line-height: 1.67;
    tab-size: 4;
    text-rendering: auto;
}
body {
    padding: 50px;
    max-width: 800px;
    margin: auto;
}
h1 {
    font-size: 2em;
    margin: 0.67em 0;
}
h1, h2, h3, h4, h5, h6 {
    margin: 1.8em 0;
    line-height: 1.33;
}
h1:after, h2:after {
    content: "";
    display: block;
    position: relative;
    top: 0.33em;
    border-bottom: 1px solid #8080805477;
}
blockquote, dl, ol, p, pre, ul {
    margin: 1.2em 0;
}
body > *:first-child {
    margin-top: 0;
}
code {
    background-color: #0000000d;
    border-radius: 3px;
    padding: 2px 4px;
}
pre>code {
    background-color: #0000000d;
    display: block;
    padding: 0.5em;
    -webkit-text-size-adjust: none;
    overflow-x: auto;
    white-space: pre;
}
code, pre, samp {
    font-family: Roboto Mono,Lucida Sans Typewriter,Lucida Console,monaco,Courrier,monospace;
    font-size: .85em;
}
pre.mermaid {
    display: flex;
    justify-content: center;
    background: transparent;
}
blockquote {
    margin-left: 0;
    margin-right: 0;
    padding: 0.1em 1em;
    border-left: 3px solid #ccc;
    color: #555;
}
table {
    border-collapse: collapse;
    margin: 1.2em 0;
}
th, td {
    border: 1px solid #ddd;
    padding: 0.3em 0.7em;
}
th {
    background: #0000000d;
}
img {
    max-width: 100%;
    height: auto;
    cursor: zoom-in;
}
a img {
    cursor: pointer;
}
#lightbox {
    position: fixed;
    inset: 0;
    z-index: 1000;
    display: none;
    overflow: hidden;
    background: #000000d9;
    cursor: zoom-out;
    touch-action: none;
}
#lightbox.open {
    display: block;
}
#lightbox img {
    position: absolute;
    left: 0;
    top: 0;
    max-width: none;
    transform-origin: 0 0;
    cursor: grab;
    user-select: none;
}
#lightbox.dragging, #lightbox.dragging img {
    cursor: grabbing;
}
a {
    color: #0c93e4;
    text-decoration: underline;
    text-decoration-skip: ink;
}
@page {
    size: A4;
    margin: 14mm 15mm 16mm;
}
@media print {
    html, body {
        background: #fff;
        color: #222;
        font-size: 10.5pt;
        line-height: 1.5;
        print-color-adjust: exact;
        -webkit-print-color-adjust: exact;
    }
    body {
        padding: 0;
        margin: 0;
        max-width: none;
    }
    h1, h2, h3, h4, h5, h6 {
        margin: 1.3em 0 0.6em;
        color: #111;
        break-after: avoid;
    }
    h1 {
        margin-top: 0;
    }
    h1:after, h2:after {
        border-bottom-color: #ccc;
    }
    blockquote, dl, ol, p, pre, ul {
        margin: 0.7em 0;
    }
    p, li {
        orphans: 3;
        widows: 3;
    }
    pre, blockquote, table, img, pre.mermaid {
        break-inside: avoid;
    }
    pre>code {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        overflow-x: visible;
    }
    table {
        margin: 0.8em 0;
    }
    tr {
        break-inside: avoid;
    }
    img {
        max-height: 240mm;
        object-fit: contain;
    }
    a {
        color: #0b6fb0;
    }
    #lightbox {
        display: none !important;
    }
}
.hljs{color:#24292e;background:#fff}.hljs-doctag,.hljs-keyword,.hljs-meta .hljs-keyword,.hljs-template-tag,.hljs-template-variable,.hljs-type,.hljs-variable.language_{color:#d73a49}.hljs-title,.hljs-title.class_,.hljs-title.class_.inherited__,.hljs-title.function_{color:#6f42c1}.hljs-attr,.hljs-attribute,.hljs-literal,.hljs-meta,.hljs-number,.hljs-operator,.hljs-selector-attr,.hljs-selector-class,.hljs-selector-id,.hljs-variable{color:#005cc5}.hljs-meta .hljs-string,.hljs-regexp,.hljs-string{color:#032f62}.hljs-built_in,.hljs-symbol{color:#e36209}.hljs-code,.hljs-comment,.hljs-formula{color:#6a737d}.hljs-name,.hljs-quote,.hljs-selector-pseudo,.hljs-selector-tag{color:#22863a}.hljs-subst{color:#24292e}.hljs-section{color:#005cc5;font-weight:700}.hljs-bullet{color:#735c0f}.hljs-emphasis{color:#24292e;font-style:italic}.hljs-strong{color:#24292e;font-weight:700}.hljs-addition{color:#22863a;background-color:#f0fff4}.hljs-deletion{color:#b31d28;background-color:#ffeef0}
`;

const js = `
function testReload() {
    const xhr = new XMLHttpRequest()
    xhr.open("GET", "/should-reload")
    xhr.send()

    xhr.onload = function() {
        if (xhr.status !== 200) return; 
        if (xhr.responseText === 'true')
            window.location.reload(true)
    }

    xhr.onerror = function() {
      console.log("Network error occurred")
    }
}
function scrollToFocus() {
    const element = document.querySelector('#focus-me');
    if (!element) return;
    console.log('scrolling to ', element);
    element.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
      inline: 'center'
    });
}
// Lightbox: click an image to open it fitted to the window, scroll to zoom
// around the cursor, drag to pan, click outside the image or Escape to close.
function setupLightbox() {
    const box = document.createElement('div');
    box.id = 'lightbox';
    const img = document.createElement('img');
    img.draggable = false;
    box.appendChild(img);
    document.body.appendChild(box);

    let scale = 1, x = 0, y = 0, minScale = 0.1;
    let drag = null;

    const apply = () => {
        img.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    };
    const fit = () => {
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) return;
        const vw = window.innerWidth, vh = window.innerHeight;
        scale = Math.min(1, (vw * 0.95) / w, (vh * 0.95) / h);
        minScale = scale / 4;
        x = (vw - w * scale) / 2;
        y = (vh - h * scale) / 2;
        apply();
    };
    const open = (src) => {
        img.onload = fit;
        img.src = src;
        box.classList.add('open');
        document.body.style.overflow = 'hidden';
        if (img.complete) fit();
    };
    const close = () => {
        box.classList.remove('open', 'dragging');
        document.body.style.overflow = '';
        drag = null;
    };

    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!(target instanceof HTMLImageElement) || box.contains(target)) return;
        if (target.closest('a')) return; // linked images keep following their link
        e.preventDefault();
        open(target.currentSrc || target.src);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && box.classList.contains('open')) close();
    });
    box.addEventListener('wheel', (e) => {
        e.preventDefault();
        const next = Math.min(40, Math.max(minScale, scale * Math.exp(-e.deltaY * 0.0015)));
        const k = next / scale;
        x = e.clientX - (e.clientX - x) * k;
        y = e.clientY - (e.clientY - y) * k;
        scale = next;
        apply();
    }, { passive: false });
    box.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        drag = { startX: e.clientX, startY: e.clientY, x, y, moved: false, onImage: e.target === img };
        box.setPointerCapture(e.pointerId);
    });
    box.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
        if (!drag.moved && Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        box.classList.add('dragging');
        x = drag.x + dx;
        y = drag.y + dy;
        apply();
    });
    box.addEventListener('pointerup', () => {
        if (!drag) return;
        const clickedOutside = !drag.moved && !drag.onImage;
        drag = null;
        box.classList.remove('dragging');
        if (clickedOutside) close();
    });
    box.addEventListener('pointercancel', () => {
        drag = null;
        box.classList.remove('dragging');
    });
}
document.addEventListener('DOMContentLoaded', setupLightbox);
setInterval(() => {
    testReload();
}, 500);
setTimeout(() => {
    scrollToFocus();
}, 100);
`;

let html = "";
let shouldReload = false;
let currentMdLine = 0;
let splittedMd = [] as string[];

let lastMdContent = [] as string[];
let lastMtime = fs.statSync(markdownFile).mtime;
let debounceId: null | Timer = null;

const serv = http.createServer(function (
  req: http.IncomingMessage,
  res: http.ServerResponse
) {
  const url = req.url!;
  if (url === "/should-reload") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(shouldReload));
    shouldReload = false;
  } else if (url === "/mermaid.min.js") {
    res.setHeader("content-type", "application/javascript");
    fs.createReadStream(MERMAID_PATH).pipe(res);
  } else if (IMAGE_TYPES[path.extname(url.split("?")[0]).toLowerCase()]) {
    // absolute path first, then relative to the markdown file
    let assetPath = decodeURIComponent(url.split("?")[0]);
    if (!fs.existsSync(assetPath)) {
      assetPath = path.join(path.dirname(markdownFile), assetPath);
    }
    if (!fs.existsSync(assetPath)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader(
      "content-type",
      IMAGE_TYPES[path.extname(assetPath).toLowerCase()]
    );
    fs.createReadStream(assetPath).pipe(res);
  } else {
    res.setHeader("content-type", "text/html");
    res.end(`
                    <!DOCTYPE html>
                    <html>
                        <head>
                            <meta charset="utf-8">
                            <meta name="viewport" content="width=device-width">
                            <title>${path.basename(markdownFile)}</title>
                            <link rel="canonical" href="https://nodejs.org/api/http.html">
                            <style>${css}</style>
                            <script>${js}</script>
                            <script src="/mermaid.min.js"></script>
                            <script>mermaid.initialize({ startOnLoad: true, theme: "neutral" });</script>
                        </head>
                        <body>${html}</body>
                    </html>
                `);
  }
});

render();

const port = await listen(serv, Number(process.env["PORT"]) || 8080);

setInterval(() => {
  const stats = fs.statSync(markdownFile);
  const mtime = stats.mtime;
  if (+mtime === +lastMtime) return;

  lastMtime = mtime;
  if (debounceId) clearTimeout(debounceId);
  debounceId = setTimeout(() => {
    try {
      render();
      shouldReload = true;
    } catch (err) {
      console.log(err);
    }
  }, 100);
}, 100);

console.log(`🚀 Server started on http://localhost:${port}`);
// Best effort: with no browser reachable (SSH, TTY, no display) the server keeps running.
const opened = await $`xdg-open http://localhost:${port}`.quiet().nothrow();
if (opened.exitCode !== 0) console.log("Could not open a browser, open the URL yourself.");

/** Listens on `startPort`, falling back to the next ports when they are taken. */
async function listen(server: http.Server, startPort: number, tries = 20) {
  for (let port = startPort; port < startPort + tries; port++) {
    const listening = await new Promise<boolean>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (err.code === "EADDRINUSE") return resolve(false);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port);
    });

    if (listening) return port;
    console.log(`⚠️  Port ${port} is already taken, trying ${port + 1}`);
  }

  throw new Error(
    `No free port found between ${startPort} and ${startPort + tries - 1}`
  );
}

function render() {
  let markdownContent = fs.readFileSync(markdownFile, { encoding: "utf8" });

  // finding on which line the change happened
  splittedMd = markdownContent.split(/\n/g);
  const lineNr = splittedMd.findIndex(
    (lineContent, lineIdx) => lineContent !== lastMdContent[lineIdx]
  );
  lastMdContent = splittedMd;

  if (lineNr > 0) currentMdLine = lineNr;

  if (currentMdLine > 0) {
    const lineSave = splittedMd[currentMdLine];

    let line = splittedMd[currentMdLine];

    splittedMd[currentMdLine] = line + CURSOR_MARKER;
    markdownContent = splittedMd.join("\n");
    splittedMd[currentMdLine] = lineSave;
  }

  html = md.render(markdownContent);

  const splittedHtml = html.split("\n");
  const currentLine = splittedHtml.findIndex((line) =>
    line.includes(CURSOR_MARKER)
  );
  if (currentLine >= 0) {
    let line = splittedHtml[currentLine].replace(CURSOR_MARKER, "");
    splittedHtml[currentLine] =
      line +
      '<span id="focus-me" style="position: absolute; visibility: none"></span>';
  }

  html = splittedHtml.join("\n");
}
