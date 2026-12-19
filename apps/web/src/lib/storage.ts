export interface StoredUserAuth {
  token: string;
  userId: string;
  username: string;
}

export interface StoredPanelSession {
  token: string;
  sessionId: string;
  projectId: string;
  device: string;
  harness: string;
}

const USER_AUTH_KEY = "tongqi.web.userAuth.v1";
const SESSIONS_KEY = "tongqi.web.panelSessions.v1";

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function loadUserAuth(): StoredUserAuth | null {
  const store = getStorage();
  if (!store) return null;
  try {
    const raw = store.getItem(USER_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredUserAuth>;
    if (
      typeof parsed.token === "string" &&
      parsed.token.length >= 32 &&
      typeof parsed.userId === "string" &&
      typeof parsed.username === "string"
    ) {
      return { token: parsed.token, userId: parsed.userId, username: parsed.username };
    }
  } catch {
    store.removeItem(USER_AUTH_KEY);
  }
  return null;
}

export function saveUserAuth(auth: StoredUserAuth): void {
  const store = getStorage();
  if (!store) return;
  try {
    store.setItem(USER_AUTH_KEY, JSON.stringify(auth));
  } catch {
    // Ignore storage quota errors; in-memory state remains authoritative.
  }
}

export function clearUserAuth(): void {
  const store = getStorage();
  if (!store) return;
  store.removeItem(USER_AUTH_KEY);
}

export function loadAllPanelSessions(): Record<string, StoredPanelSession> {
  const store = getStorage();
  if (!store) return {};
  try {
    const raw = store.getItem(SESSIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<StoredPanelSession>>;
    const valid: Record<string, StoredPanelSession> = {};
    for (const [projectId, entry] of Object.entries(parsed)) {
      if (
        entry &&
        typeof entry.token === "string" &&
        entry.token.length >= 32 &&
        typeof entry.sessionId === "string" &&
        typeof entry.device === "string" &&
        typeof entry.harness === "string"
      ) {
        valid[projectId] = {
          token: entry.token,
          sessionId: entry.sessionId,
          projectId,
          device: entry.device,
          harness: entry.harness
        };
      }
    }
    return valid;
  } catch {
    store.removeItem(SESSIONS_KEY);
    return {};
  }
}

export function savePanelSession(session: StoredPanelSession): void {
  const store = getStorage();
  if (!store) return;
  try {
    const all = loadAllPanelSessions();
    all[session.projectId] = session;
    store.setItem(SESSIONS_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota errors.
  }
}

export function clearPanelSession(projectId: string): void {
  const store = getStorage();
  if (!store) return;
  const all = loadAllPanelSessions();
  if (projectId in all) {
    delete all[projectId];
    try {
      store.setItem(SESSIONS_KEY, JSON.stringify(all));
    } catch {
      store.removeItem(SESSIONS_KEY);
    }
  }
}

export function clearAllCredentials(): void {
  const store = getStorage();
  if (!store) return;
  store.removeItem(USER_AUTH_KEY);
  store.removeItem(SESSIONS_KEY);
}
