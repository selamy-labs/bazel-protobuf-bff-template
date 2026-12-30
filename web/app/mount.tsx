import { StrictMode, type ReactElement } from "react";
import { createRoot } from "react-dom/client";

/** The page's patience for one call. The server caps any deadline at its own maximum (bff/transport). */
export const deadlineMs = 2000;

export async function start<Config extends { bffUrl: string }>(
  render: (config: Config) => ReactElement,
): Promise<void> {
  // Relative to the page, so a site under a base path reads its own configuration (spec 012 FR-019).
  const response = await fetch("config.json");
  const config = (await response.json()) as Config;
  const root = document.getElementById("root");
  if (root === null) {
    throw new Error("the page has no root element");
  }
  createRoot(root).render(<StrictMode>{render(config)}</StrictMode>);
}
