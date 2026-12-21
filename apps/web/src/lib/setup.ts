import type { AccessMode, HubRole } from "./access";
import type { StoredUserAuth } from "./storage";

export type SetupStatus = {
  phase: "configured" | "locked" | "setup";
  reason?: "keys" | "https" | "existing";
};

export type SetupSession = {
  binding: string;
  expired?: boolean;
  app: { slug: string; login: string; githubId: number; expiresAt: string } | null;
};

type SetupResults = {
  status: SetupStatus;
  unlock: SetupSession;
  manifest: { state: string; validForMs: number; manifest: { redirect_url: string } };
  convert: { app: NonNullable<SetupSession["app"]> };
  authorize: { state: string; validForMs: number; authorizeUrl: string };
  finish: StoredUserAuth & {
    githubId?: number;
    hubRole?: HubRole;
    hubAccessMode?: AccessMode;
    onboardingRequired?: boolean;
  };
  stop: { ok: true };
  cancel: { ok: true };
  reset: { ok: true };
};

// Never reflect a GitHub response, request body or server exception in the UI.
export async function setupRequest<K extends keyof SetupResults>(
  action: K,
  payload: Record<string, string>,
  signal?: AbortSignal
): Promise<SetupResults[K]> {
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetch("/v1/setup/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    // Keep the Origin header on POST under the panel’s no-referrer policy.
    mode: "same-origin",
    referrerPolicy: "strict-origin",
    redirect: "error",
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  });
  const result = await response.json();
  // Only fall back for the previous Hub's JSON error. An HTML 404 from a
  // misconfigured proxy must leave a visible way to retry the status probe.
  if (action === "status" && response.status === 404 && result?.error?.code === "NOT_FOUND")
    return { phase: "configured" } as SetupResults[K];
  if (!response.ok) {
    const code = result?.error?.code;
    if (code === "FORBIDDEN" && !["status", "convert", "finish"].includes(action)) throw Error("LOCKED");
    throw Error(["UNAUTHENTICATED", "FORBIDDEN", "CONFLICT"].includes(code) ? code : "FAILED");
  }
  return result;
}

function postManifest(popup: Window, { state, manifest }: SetupResults["manifest"]) {
  if (manifest.redirect_url !== location.origin + "/github/manifest") throw Error("CALLBACK");
  // Only the public manifest goes to GitHub. Submit in the already-opened window.
  const form = popup.document.createElement("form");
  form.method = "post";
  form.action = "https://github.com/settings/apps/new?state=" + state;
  const field = popup.document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = JSON.stringify(manifest);
  form.append(field);
  popup.document.body.append(form);
  form.submit();
}

function authorize(popup: Window, { state, authorizeUrl }: SetupResults["authorize"]) {
  const target = new URL(authorizeUrl);
  if (
    target.origin !== "https://github.com" ||
    target.pathname !== "/login/oauth/authorize" ||
    target.searchParams.get("state") !== state ||
    target.searchParams.get("redirect_uri") !== location.origin + "/github/callback"
  )
    throw Error("CALLBACK");
  popup.location.replace(target.href);
}

export function githubCallback(
  popup: Window,
  start: SetupResults["manifest"] | SetupResults["authorize"],
  signal: AbortSignal
): Promise<{ state: string; code: string }> {
  const { state, validForMs } = start;
  signal.throwIfAborted();
  if (!/^[\w-]{43}$/.test(state) || !(validForMs > 0 && validForMs <= 600_000)) throw Error("CALLBACK");
  const channel = new BroadcastChannel("tongqi.github." + state);
  const deferred = Promise.withResolvers<{ state: string; code: string }>();
  const stop = () => deferred.reject(Error("CANCELLED"));
  const timeout = setTimeout(() => deferred.reject(Error("EXPIRED")), validForMs);
  signal.addEventListener("abort", stop);
  channel.onmessage = ({ data }) => {
    if (data?.state !== state) return;
    if (typeof data.code !== "string" || !data.code) return stop();
    deferred.resolve({ state, code: data.code });
  };
  try {
    if ("manifest" in start) postManifest(popup, start);
    else authorize(popup, start);
  } catch (error) {
    deferred.reject(error);
  }
  return deferred.promise.finally(() => {
    signal.removeEventListener("abort", stop);
    clearTimeout(timeout);
    channel.close();
  });
}
