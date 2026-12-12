import { test } from "../harness.mjs";
import { visitPage } from "./page-server.mjs";

const { "constr\u0075ctor": ctor } = () => {};
void ctor;

test("a story with a forbidden binding", async ({ journeys }) => {
  await visitPage(journeys, "the page");
});
