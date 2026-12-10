// Layout check of the Zen board with 60 projects, 51 open requests and 3 limited seats.
//   node apps/web/layout-check/layout-check.mjs apps/web/layout-check/zen-board.config.mjs [out dir]
// Playwright comes from NODE_PATH. The page is served by this package's own Vite dev server.
import * as NodeChildProcess from "node:child_process";
const { spawn } = NodeChildProcess;
import * as NodeURL from "node:url";
const { fileURLToPath } = NodeURL;

const root = fileURLToPath(new URL("..", import.meta.url));
const PAGE = process.env.LAYOUT_PAGE ?? "/layout-check/board.html";

export default {
  start: async () => {
    const port = 5900 + Math.floor(Math.random() * 90);
    // Own process group, so stop ends vite and its children only.
    const child = spawn(
      "../../node_modules/.bin/vp",
      ["dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
      {
        cwd: root,
        detached: true,
        stdio: "ignore",
        env: { ...process.env, T3CODE_SINGLE_ORIGIN_DEV: "1" },
      },
    );
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        if ((await fetch(url + PAGE)).ok) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return {
      url,
      stop: async () => {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
      },
    };
  },
  paths: [PAGE],
  waitFor: "[data-zen-board]",
  cards: "[data-zen-board-row]",
  regions: [["header", "[data-zen-board] > .\\@container"]],
  siblings: ["header > *", "[data-zen-board-row] > *"],
  hold: PAGE,
};
