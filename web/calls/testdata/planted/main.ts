// A planted page: one call used directly, one through a type the page declares, and two never used.
import type { Client } from "@connectrpc/connect";

import type { SignInService } from "../../../../proto/template/auth/v1/auth_pb.js";
import type { NoteService } from "../../../../proto/template/notes/v1/notes_pb.js";

/** A narrower client the page declares for itself. Naming a call here does not use it. */
type Discovery = {
  getSignInDiscovery: (request: Record<string, never>) => Promise<unknown>;
  exchangeSignInCode: (request: Record<string, never>) => Promise<unknown>;
};

export type OnlyNamed = Client<typeof NoteService>["getNote"];

function discover(client: Discovery): Promise<unknown> {
  return client.getSignInDiscovery({});
}

export function page(
  notes: Client<typeof NoteService>,
  signIn: Client<typeof SignInService>,
): Promise<unknown>[] {
  return [notes.createNote({}), discover(signIn)];
}
