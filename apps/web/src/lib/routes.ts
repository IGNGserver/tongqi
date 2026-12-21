import type { NavSection } from "@/components/OverviewPanel";

export type RepoTab =
  | "overview"
  | "messages"
  | "tasks"
  | "conflicts"
  | "dependencies"
  | "sessions"
  | "settings";

export type AdminTab = "overview" | "users" | "access" | "audit" | "system";

const LAST_REPO_KEY = "tongqi.last_repo_slug";

export function splitRepoFullName(fullName: string): { owner: string; repo: string } {
  const parts = fullName.split("/");
  if (parts.length >= 2) {
    return { owner: parts[0], repo: parts.slice(1).join("/") };
  }
  return { owner: "repo", repo: fullName };
}

export function repoBasePath(fullName: string): string {
  const { owner, repo } = splitRepoFullName(fullName);
  return `/r/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function repoTabPath(fullName: string, tab: RepoTab = "overview"): string {
  const base = repoBasePath(fullName);
  if (tab === "overview") return base;
  return `${base}/${tab}`;
}

export function myReposPath(fullName?: string): string {
  if (!fullName) return "/my-repos";
  const { owner, repo } = splitRepoFullName(fullName);
  return `/my-repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function adminTabPath(tab: AdminTab = "overview"): string {
  if (tab === "overview") return "/admin";
  return `/admin/${tab}`;
}

export function settingsPath(): string {
  return "/settings";
}

export function navSectionToRepoTab(section: NavSection): RepoTab | null {
  switch (section) {
    case "overview":
      return "overview";
    case "messages":
      return "messages";
    case "tasks":
      return "tasks";
    case "conflicts":
      return "conflicts";
    case "dependencies":
      return "dependencies";
    case "sessions":
      return "sessions";
    case "admin":
      return "settings";
    default:
      return null;
  }
}

export function repoTabToNavSection(tab: RepoTab): NavSection {
  return tab === "settings" ? "admin" : tab;
}

export function saveLastRepoSlug(fullName: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_REPO_KEY, fullName.toLowerCase());
  } catch {
    // ignore storage quota errors
  }
}

export function loadLastRepoSlug(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(LAST_REPO_KEY);
  } catch {
    return null;
  }
}
