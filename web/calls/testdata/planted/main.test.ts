// The only use of GetNote is this test, which no page reaches.
import type { Client } from "@connectrpc/connect";

import type { NoteService } from "../../../../proto/template/notes/v1/notes_pb.js";

export const reads = (notes: Client<typeof NoteService>): Promise<unknown> => notes.getNote({});
