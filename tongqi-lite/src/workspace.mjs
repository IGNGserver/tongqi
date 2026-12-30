import fs from "node:fs";
import path from "node:path";

export function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function realDirectory(candidate) {
  const real = fs.realpathSync(candidate);
  if (!fs.statSync(real).isDirectory()) throw new Error("not a directory");
  return real;
}

/** True when `child` is `parent` itself or lives inside it (lexical path check). */
export function isWithin(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Walk up from a directory looking for a `.git` file or directory. */
export function findGitTop(start) {
  let dir = path.resolve(start);
  try {
    if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {
    return null;
  }
  for (;;) {
    try {
      fs.lstatSync(path.join(dir, ".git"));
      return dir;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Resolve the git common dir for a worktree (handles `.git` file + commondir). */
export function gitCommonDir(root) {
  const dotgit = path.join(root, ".git");
  try {
    const st = fs.lstatSync(dotgit);
    if (st.isDirectory()) return fs.realpathSync(dotgit);
    if (!st.isFile()) return null;
    const text = fs.readFileSync(dotgit, "utf8");
    const match = text.match(/^gitdir:\s*(.+?)\s*$/m);
    if (!match) return null;
    const gitdir = path.resolve(root, match[1]);
    let common = gitdir;
    try {
      const c = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
      if (c) common = path.resolve(gitdir, c);
    } catch {
      // normal git dir (not a linked worktree)
    }
    return fs.realpathSync(common);
  } catch {
    return null;
  }
}

/** Best-effort label from `remote.origin.url`, falling back to the directory name. */
export function detectRepoName(root) {
  try {
    const common = gitCommonDir(root);
    if (common) {
      const config = fs.readFileSync(path.join(common, "config"), "utf8");
      const section = config.split(/(?=^\[)/m).find((s) => /^\[remote\s+"origin"\]/.test(s.trim()));
      if (section) {
        const m = section.match(/^\s*url\s*=\s*(.+?)\s*$/m);
        if (m) {
          let url = m[1].replace(/\.git\/?$/, "").replace(/\/+$/, "");
          if (/^[^/]+:\d+\//.test(url)) {
            // country pickers etc. — unusual URLs are simply not used as labels
          }
          if (url.startsWith("git@") || url.startsWith("ssh://") || /^[^/]+:/.test(url)) {
            url = url.replace(/^[^:]+:/, "");
          }
          const parts = url.split("/").filter(Boolean);
          if (parts.length >= 2) return parts.slice(-2).join("/");
          if (parts.length === 1) return parts[0];
        }
      }
    }
  } catch {
    // a missing/odd remote must never block coordination
  }
  return path.basename(root);
}

/**
 * Default state location:
 *   <git-common-dir>/tongqi-lite  (shared across linked worktrees, never tracked)
 *   <workspace>/.tongqi-lite      (non-git workspace)
 * Override with TONGQI_LITE_STATE_DIR (or legacy TONGQI_LITE_HOME): one state dir per project.
 */
export function resolveStateDir(root, env = process.env) {
  const override = String(env.TONGQI_LITE_STATE_DIR ?? env.TONGQI_LITE_HOME ?? "").trim();
  if (override) {
    return { stateDir: path.resolve(override), source: "env" };
  }
  const common = gitCommonDir(root);
  if (common) return { stateDir: path.join(common, "tongqi-lite"), source: "git" };
  return { stateDir: path.join(root, ".tongqi-lite"), source: "workspace" };
}
