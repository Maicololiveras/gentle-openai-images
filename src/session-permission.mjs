import { createHash } from "node:crypto";

const CLOSED = "Image generation requires an active interactive session.";
const CANCELED = "Image generation was canceled.";
const DENIED = "Image generation was not approved.";

function whileActive(decision, signal) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => resolve(false);
    signal.addEventListener("abort", stop, { once: true });
    const finish = (value) => {
      signal.removeEventListener("abort", stop);
      resolve(value === true && !signal.aborted);
    };
    void decision.then(finish, () => finish(false));
  });
}

export function sessionPermission(model) {
  // No session entries, files, settings, or agent tool parameters can restore consent.
  let active;
  let closed = false;

  function revoke() {
    const previous = active;
    active = undefined;
    previous?.abort.abort();
  }

  return {
    revoke,
    start() { revoke(); closed = false; },
    close() { closed = true; revoke(); },
    async acquire(ctx, callerSignal, workspace, key) {
      if (callerSignal?.aborted) return { error: CANCELED };
      const manager = ctx.sessionManager;
      const id = manager?.getSessionId?.();
      if (closed || !ctx.hasUI || !id) return { error: CLOSED };
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const scope = JSON.stringify([workspace.path, String(workspace.dev), String(workspace.ino), fingerprint]);
      if (active?.manager !== manager || active.id !== id || active.scope !== scope) {
        revoke();
        active = { manager, id, scope, abort: new AbortController(), approved: false };
      }
      const grant = active;
      const signal = callerSignal ? AbortSignal.any([callerSignal, grant.abort.signal]) : grant.abort.signal;
      const isCurrent = () => !closed && active === grant && ctx.hasUI
        && ctx.sessionManager === manager && manager.getSessionId() === id;
      if (!grant.approved) {
        // Two parallel tool calls share the first dialog. The first caller's
        // cancellation invalidates that decision; another caller cannot revive it.
        grant.pending ??= whileActive(Promise.resolve().then(() => {
          if (signal.aborted || !isCurrent()) return false;
          return ctx.ui.confirm("Allow OpenAI images for this chat?",
            "This chat may send multiple prompts to OpenAI for " + model
            + " images and use API credits each time. This does not allow other chats. "
            + "Stop future requests with /images-revoke.", { signal });
        }), signal).then((approved) => {
          grant.approved = approved && isCurrent();
          return grant.approved;
        }).finally(() => { grant.pending = undefined; });
        const approved = await whileActive(grant.pending, signal);
        if (signal.aborted || !isCurrent()) return { error: CANCELED };
        if (!approved) return { error: DENIED };
      }
      return { signal, isCurrent };
    },
  };
}
