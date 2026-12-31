import { useMemo, useRef, useState, type ReactElement } from "react";

import { App } from "./App.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { deadlineMs, start } from "./mount.js";
import { testCredential, TestIdentity } from "./test-identity.js";
import { createNotesClient } from "../client/transport.js";

function RenderFault(): ReactElement {
  throw new Error("planted render error");
}

/** The development build throws while rendering when the page is opened with this fragment. */
const plantedRenderError = "#planted-render-error";

function Development({ baseUrl }: { baseUrl: string }): ReactElement {
  const [subject, setSubject] = useState("ana");
  const current = useRef(subject);
  current.current = subject;
  const client = useMemo(
    () =>
      createNotesClient(baseUrl, () => testCredential(current.current), {
        deadlineMs,
      }),
    [baseUrl],
  );
  return (
    <>
      <TestIdentity subject={subject} onChange={setSubject} />
      <ErrorBoundary>
        <App client={client} sessionScope={subject === "" ? null : `dev:${subject}`} />
        {window.location.hash === plantedRenderError ? <RenderFault /> : null}
      </ErrorBoundary>
    </>
  );
}

void start((config) => <Development baseUrl={config.bffUrl} />);
