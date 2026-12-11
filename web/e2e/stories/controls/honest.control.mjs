// Control: a story that runs through the harness, checks its screen and ends quietly. The gate must accept it,
// so the other controls fail for what they do, not because the gate refuses everything.
import { test } from "../harness.mjs";
import { visitPage } from "./page-server.mjs";

test("an honest story through the harness", async ({ journeys }) => {
  await visitPage(journeys, "the page");
});
