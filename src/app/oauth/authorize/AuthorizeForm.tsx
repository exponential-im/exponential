"use client";

import { useState } from "react";
import { PRODUCT_NAME } from "~/lib/brand";
import type { AuthorizeParams } from "~/server/mcp/oauth/authorizeRequest";
import { api } from "~/trpc/react";

/** A workspace the person may give a new agent (they hold at least `member` there). */
export interface ConsentWorkspace {
  id: string;
  name: string;
  isPersonal: boolean;
}

/** The agent an earlier connection of this app acts as, when there is one. */
export interface ConsentReconnect {
  agentName: string;
  /** The agent's workspaces now; ticked to start with. */
  workspaceIds: string[];
  /** Keys the agent also has, and other apps connected as it: they see the same workspaces. */
  keys: number;
  otherApps: number;
}

interface AuthorizeFormProps {
  /** The authorization request exactly as received; `approve` re-validates it server-side. */
  request: AuthorizeParams;
  clientName: string;
  /** Where approving sends the person, as the server describes the redirect URI. */
  returnTo: string;
  workspaces: ConsentWorkspace[];
  /** Set when this app connected before: approving reconnects it to the same agent. */
  reconnect: ConsentReconnect | null;
  /** False while `MCP_OAUTH_MODE` is `admin` and the person is not an admin. */
  canApprove: boolean;
  /** The client's redirect URI carrying `access_denied`, built by the server. */
  denyHref: string;
}

/**
 * A first connection takes two steps: `setup` names the agent the app acts as
 * and picks its workspaces, `review` says what approving does. Nothing is
 * written until Approve, which creates the agent and the connection together.
 * An app that connected before gets one screen instead: it reconnects to the
 * same agent, with its workspaces ticked to start with.
 */
type Step = "setup" | "review";

const NAME_MAX = 100;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function AuthorizeForm({
  request,
  clientName,
  returnTo,
  workspaces,
  reconnect,
  canApprove,
  denyHref,
}: AuthorizeFormProps) {
  const [step, setStep] = useState<Step>("setup");
  const [newName, setNewName] = useState(clientName.slice(0, NAME_MAX));
  // On reconnect the agent's current workspaces start ticked; on a first
  // connection a lone workspace does, as the only possible answer.
  const [workspaceIds, setWorkspaceIds] = useState<string[]>(() => {
    if (reconnect) return workspaces.filter((w) => reconnect.workspaceIds.includes(w.id)).map((w) => w.id);
    return workspaces.length === 1 && workspaces[0] ? [workspaces[0].id] : [];
  });
  const [error, setError] = useState<string | null>(null);
  const [isNavigating, setIsNavigating] = useState(false);

  const approve = api.oauthConnection.approve.useMutation({
    onSuccess: ({ redirectTo }) => {
      setIsNavigating(true);
      window.location.href = redirectTo;
    },
    onError: (err) => setError(err.message),
  });
  const isBusy = approve.isPending || isNavigating;

  const deny = (
    <a className="btn-secondary" href={denyHref}>
      Deny
    </a>
  );
  const errorBox = error && (
    <p className="auth-error" role="alert">
      {error}
    </p>
  );
  const returnNote = (
    <p className="auth-note">
      Approving sends you back to <b>{returnTo}</b>. Only continue if you started this from {clientName}.
    </p>
  );

  if (!canApprove) {
    return (
      <div className="verify-form">
        <p className="auth-error" role="alert">
          Connecting apps with OAuth is limited to admins on this install for now.
        </p>
        {deny}
      </div>
    );
  }

  if (workspaces.length === 0) {
    return (
      <div className="verify-form">
        <p className="auth-error" role="alert">
          An agent needs at least one workspace to work in, and you aren&apos;t a member of any workspace you can
          share. Ask a workspace owner to make you a member, then start again from {clientName}.
        </p>
        {deny}
      </div>
    );
  }

  const chosen = workspaces.filter((workspace) => workspaceIds.includes(workspace.id));
  const name = newName.trim();

  const workspacePicker = (
    <fieldset className="consent-agents">
      <legend className="field__label">Which workspaces can it see?</legend>
      {workspaces.map((workspace) => (
        <label key={workspace.id} className="consent-agent">
          <input
            type="checkbox"
            checked={workspaceIds.includes(workspace.id)}
            onChange={(event) =>
              setWorkspaceIds((ids) =>
                event.target.checked ? [...ids, workspace.id] : ids.filter((id) => id !== workspace.id),
              )
            }
          />
          <span className="consent-agent__text">
            <span className="consent-agent__name">{workspace.name}</span>
            {workspace.isPersonal && <span className="consent-agent__desc">Your personal workspace</span>}
          </span>
        </label>
      ))}
      <p className="field__hint">Pick at least one. You can change this later in Settings → Agents.</p>
    </fieldset>
  );

  if (reconnect) {
    const sharedWith = [
      reconnect.keys > 0 ? count(reconnect.keys, "key", "keys") : null,
      reconnect.otherApps > 0 ? count(reconnect.otherApps, "other connected app", "other connected apps") : null,
    ].filter(Boolean);
    return (
      <form
        className="verify-form"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          approve.mutate({ request, workspaceIds: chosen.map((workspace) => workspace.id) });
        }}
      >
        <h2 className="consent-heading">Reconnect {clientName}</h2>
        <p className="consent-intro">
          {clientName} connected before, as your agent <b>{reconnect.agentName}</b>. Approving connects it again,
          to the same agent. It can see the workspaces ticked below: change them if you like.
        </p>
        {sharedWith.length > 0 && (
          <p className="auth-note">
            <b>{reconnect.agentName}</b> also has {sharedWith.join(" and ")}. The workspaces you choose here apply
            to {sharedWith.length > 1 || reconnect.keys + reconnect.otherApps > 1 ? "them" : "it"} too.
          </p>
        )}
        {workspacePicker}
        {errorBox}

        {returnNote}
        <button type="submit" className="btn-primary" disabled={isBusy || chosen.length === 0}>
          {isBusy ? "Connecting…" : `Approve ${clientName}`}
        </button>
        {deny}
      </form>
    );
  }

  if (step === "setup") {
    return (
      <form
        className="verify-form"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          setStep("review");
        }}
      >
        <p className="consent-step">Step 1 of 2</p>
        <h2 className="consent-heading">Set up an agent for {clientName}</h2>
        <p className="consent-intro">
          {clientName} works in {PRODUCT_NAME} as an <b>agent</b>: a helper account that belongs to you. It can
          only see the workspaces you pick here, and everything it does is labelled with its name, so you can
          always tell its work from yours.
        </p>

        <div className="field">
          <label className="field__label" htmlFor="consent-agent-name">
            Agent name
          </label>
          <input
            id="consent-agent-name"
            className="field__input"
            value={newName}
            maxLength={NAME_MAX}
            onChange={(event) => setNewName(event.target.value)}
            required
          />
          <p className="field__hint">You&apos;ll see this name next to everything {clientName} creates.</p>
        </div>

        {workspacePicker}

        <button type="submit" className="btn-primary" disabled={!name || chosen.length === 0}>
          Continue
        </button>
        {deny}
      </form>
    );
  }

  return (
    <form
      className="verify-form"
      onSubmit={(event) => {
        event.preventDefault();
        setError(null);
        approve.mutate({ request, agentName: name, workspaceIds: chosen.map((workspace) => workspace.id) });
      }}
    >
      <p className="consent-step">Step 2 of 2</p>
      <h2 className="consent-heading">Approve {clientName}</h2>
      <p className="consent-intro">
        Approving creates your agent <b>{name}</b> and connects {clientName} to it. {clientName} will be able to
        read and change things in <b>{chosen.map((workspace) => workspace.name).join(", ")}</b>, and nothing
        else.
      </p>
      <button type="button" className="consent-back" onClick={() => setStep("setup")} disabled={isBusy}>
        Change the name or workspaces
      </button>
      {errorBox}

      {returnNote}
      <button type="submit" className="btn-primary" disabled={isBusy}>
        {isBusy ? "Connecting…" : `Approve ${clientName}`}
      </button>
      {deny}
    </form>
  );
}
