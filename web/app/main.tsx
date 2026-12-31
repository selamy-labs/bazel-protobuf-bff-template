import { useMemo, type ReactElement } from "react";

import { App } from "./App.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { deadlineMs, start } from "./mount.js";
import { SignInPanel, useSignIn, type SessionEnd } from "./signin/SignIn.js";
import type { SignInConfig } from "./signin/oidc.js";
import { createNotesClient, createSignInClient } from "../client/transport.js";

/** What the site's config.json says: where the server is, and the issuer to sign in with, if any. */
type PageConfig = { bffUrl: string; signIn?: SignInConfig };

function Production({ config }: { config: PageConfig }): ReactElement {
  // The sign-in is mediated by the BFF over Connect (spec 012 FR-016, Row 95); with none configured, every call
  // goes without a credential and the server refuses it.
  const signInClient = useMemo(
    () => createSignInClient(config.bffUrl, { deadlineMs }),
    [config.bffUrl],
  );
  const signIn = useSignIn(config.signIn, signInClient);
  const client = useMemo(
    () => createNotesClient(config.bffUrl, signIn.credential, { deadlineMs }),
    [config.bffUrl, signIn.credential],
  );
  const sessionScope =
    signIn.state.status === "signed-in"
      ? `oidc:${signIn.state.session.issuer}\0${signIn.state.session.clientId}\0${signIn.state.session.subject}`
      : null;
  const sessionEnd: SessionEnd =
    signIn.state.status === "signed-out" ? (signIn.state.endedBy ?? "none") : "none";
  return (
    <>
      <SignInPanel signIn={signIn} />
      <ErrorBoundary>
        <App client={client} sessionScope={sessionScope} sessionEnd={sessionEnd} />
      </ErrorBoundary>
    </>
  );
}

void start<PageConfig>((config) => <Production config={config} />);
