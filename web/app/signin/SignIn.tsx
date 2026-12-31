import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";

import {
  begin,
  complete,
  current,
  returned,
  signOut as forget,
  SignInError,
  type Ports,
  type Reason,
  type Session,
  type SignInConfig,
  type SignInTransport,
} from "./oidc.js";

/** Thrown by credential() when a previously active session has just expired at call time. */
export class SessionExpiredError extends Error {
  constructor() {
    super("Authentication is required.");
    this.name = "SessionExpiredError";
  }
}

/** Why the user is signed out, when that transition just happened. */
export type SessionEnd = "none" | "sign-out" | "expired" | "expired-on-call";

/** What the sign-in is doing, or last did. Each state renders differently, and none is implied. */
type SignInState =
  | { status: "unconfigured" }
  | { status: "signed-out"; endedBy?: Exclude<SessionEnd, "none"> }
  | { status: "completing" }
  | { status: "signed-in"; session: Session }
  | { status: "failed"; reason: Reason };

const messages: Record<Reason, string> = {
  discovery: "The sign-in service could not be reached. Try again.",
  denied: "Sign-in was declined.",
  state: "This sign-in did not start in this tab. Try again.",
  token: "The sign-in service issued no credential. Try again.",
  claims: "The credential issued is not for this site.",
};

/** The real browser ports wired to the generated Connect SignInService client. */
function browserPorts(client: SignInTransport): Ports {
  return {
    client,
    storage: sessionStorage,
    crypto,
    now: () => Date.now(),
  };
}

/** The page's own address without query or fragment: where the issuer sends the browser back. */
function redirectUri(): string {
  return location.origin + location.pathname;
}

function initial(config: SignInConfig | undefined, ports: Ports): SignInState {
  if (config === undefined) {
    return { status: "unconfigured" };
  }
  if (returned(location.search) !== null) {
    return { status: "completing" };
  }
  const session = current(ports, config);
  return session === null ? { status: "signed-out" } : { status: "signed-in", session };
}

function failed(error: unknown): SignInState {
  return {
    status: "failed",
    reason: error instanceof SignInError ? error.reason : "token",
  };
}

export type SignIn = {
  state: SignInState;
  /** The credential for the generated client: the session's while it lasts, else none. */
  credential: () => string | null;
  signIn: () => void;
  signOut: () => void;
};

export function useSignIn(config: SignInConfig | undefined, client: SignInTransport): SignIn {
  const ports = useMemo(() => browserPorts(client), [client]);
  const [state, setState] = useState<SignInState>(() => initial(config, ports));
  const signedInRef = useRef(state.status === "signed-in");
  // A return is answered once: the effect runs once even where React mounts twice to check effects.
  const answered = useRef(false);
  useEffect(() => {
    const back = returned(location.search);
    if (config === undefined || back === null || answered.current) {
      return;
    }
    answered.current = true;
    // The query carried the issuer's answer; the address shown is the page's own again.
    history.replaceState(null, "", redirectUri());
    complete(config, back, ports)
      .then((session) => {
        signedInRef.current = true;
        setState({ status: "signed-in", session });
      })
      .catch((error: unknown) => setState(failed(error)));
  }, [config, ports]);
  // Re-check expiry in short steps and on focus/visibility so wake from sleep clears stale drafts.
  useEffect(() => {
    if (state.status !== "signed-in") {
      return;
    }
    const maxStepMs = 5_000;
    let timer = 0;
    const check = (): void => {
      window.clearTimeout(timer);
      const remaining = state.session.expiresAt - ports.now();
      if (remaining <= 0) {
        if (current(ports, config) === null) {
          signedInRef.current = false;
          setState((shown) =>
            shown.status === "signed-in" ? { status: "signed-out", endedBy: "expired" } : shown,
          );
        }
        return;
      }
      timer = window.setTimeout(check, Math.min(remaining, maxStepMs));
    };
    const onVisibility = (): void => {
      if (document.visibilityState !== "hidden") {
        check();
      }
    };
    check();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", check);
    };
  }, [state, ports, config]);
  // Last look at the credential: if a signed-in session just expired, stop the call here.
  const credential = useCallback(() => {
    const session = current(ports, config);
    if (session !== null) {
      return session.credential;
    }
    if (signedInRef.current) {
      signedInRef.current = false;
      setState({ status: "signed-out", endedBy: "expired-on-call" });
      throw new SessionExpiredError();
    }
    return null;
  }, [ports, config]);
  const signIn = useCallback(() => {
    if (config === undefined) {
      return;
    }
    begin(config, redirectUri(), ports)
      .then((url) => location.assign(url))
      .catch((error: unknown) => setState(failed(error)));
  }, [config, ports]);
  const signOut = useCallback(() => {
    signedInRef.current = false;
    forget(ports);
    setState({ status: "signed-out", endedBy: "sign-out" });
  }, [ports]);
  return { state, credential, signIn, signOut };
}

export function SignInPanel({ signIn }: { signIn: SignIn }): ReactElement {
  const { state } = signIn;
  const button = (
    <button type="button" onClick={signIn.signIn}>
      Sign in
    </button>
  );
  switch (state.status) {
    case "unconfigured":
      return <p role="status">Sign-in is not configured in this build.</p>;
    case "signed-out":
      return (
        <aside data-testid="sign-in">
          <p role="status">Not signed in.</p>
          {button}
        </aside>
      );
    case "completing":
      return (
        <aside data-testid="sign-in">
          <p role="status">Signing in…</p>
        </aside>
      );
    case "signed-in":
      return (
        <aside data-testid="sign-in">
          <p role="status" data-testid="signed-in">
            Signed in as {state.session.subject}
          </p>
          <button type="button" onClick={signIn.signOut}>
            Sign out
          </button>
        </aside>
      );
    case "failed":
      return (
        <aside data-testid="sign-in">
          <p role="alert">{messages[state.reason]}</p>
          {button}
        </aside>
      );
  }
}
