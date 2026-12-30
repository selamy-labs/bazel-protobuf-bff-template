// A page whose client does not resolve. Judging it would miss every use.
import { client } from "./absent.js";

export const read = (): unknown => client.getNote({});
