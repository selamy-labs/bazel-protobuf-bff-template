import type { Client } from "@connectrpc/connect";

import type { SignInService } from "../../../../proto/template/auth/v1/auth_pb.js";

type Discovery = {
  getSignInDiscovery: (request: Record<string, never>) => Promise<unknown>;
};

export function retain(real: Client<typeof SignInService>): Discovery {
  return real;
}

const local: Discovery = {
  getSignInDiscovery: async () => ({ authorizationEndpoint: "" }),
};

export const find = () => local.getSignInDiscovery({});
