// Control: a story whose page throws after the last checkpoint, while the story's body has already returned.
// The journeys fixture must still see it: it drains and closes the pages before its final check.
import { test } from "../harness.mjs";
import { visitPage } from "./page-server.mjs";

const LATE_ERROR = "a late failure after the last checkpoint";

test("a page error after the last checkpoint", async ({ journeys }) => {
  await visitPage(
    journeys,
    "before the late error",
    `<script>setTimeout(() => { throw new Error("${LATE_ERROR}"); }, 300);</script>`,
  );
});
