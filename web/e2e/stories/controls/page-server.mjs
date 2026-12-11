// A one-page server for the gate's controls: the page at "/", and an empty answer for anything else the browser
// asks for, so a control fails only for what it is about. visitPage opens it as a story would, through the
// journeys fixture, and checks its one screen.
import http from "node:http";

import { checkpointScreen, expect } from "../harness.mjs";

async function servePage(html) {
  const server = http.createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    response.writeHead(204);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const document = (script) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Notes</title></head>
<body><main><h1>Notes</h1><p>Nothing here yet.</p></main>${script}</body>
</html>`;

/** Serves the page with script appended, opens it through journeys, and checks its screen once as label. */
export async function visitPage(journeys, label, script = "") {
  const site = await servePage(document(script));
  try {
    const page = await journeys.open({ allowedOrigins: [site.origin] });
    await page.goto(site.origin);
    await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();
    await checkpointScreen(page, [site.origin], label);
  } finally {
    // The page is already loaded; nothing after the checkpoint needs the server.
    await site.close();
  }
}
