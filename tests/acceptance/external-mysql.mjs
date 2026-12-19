import assert from "node:assert/strict";
import { request } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [mode, origin, statePath] = process.argv.slice(2);
if (!mode || !origin || !statePath) {
  throw Error("usage: external-mysql.mjs <write|verify> <origin> <state-file>");
}

assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

async function waitReady(base) {
  let last = "no response";
  for (let i = 0; i < 180; i++) {
    try {
      const response = await fetch(base + "/health");
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : "fetch failure";
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("Hub health check timed out: " + last);
}

async function call(base, op, token, body) {
  // Compose exposes only a random loopback port. Model the fixed original
  // Host and Origin preserved by the HTTPS proxy across stack recreations.
  return new Promise((resolve, reject) => {
    const req = request(
      base + "/v1/" + op,
      {
        method: "POST",
        headers: {
          host: "hub.example.test",
          origin: "https://hub.example.test",
          "content-type": "application/json",
          ...(token ? { authorization: "Bearer " + token } : {}),
        },
        signal: AbortSignal.timeout(30000),
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(Error(op + " failed with HTTP " + res.statusCode));
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(Error("Invalid response from " + op));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function install(base) {
  assert.deepEqual(await call(base, "setup/status", "", {}), { phase: "setup" });
  const { binding } = await call(base, "setup/unlock", "", { token: process.env.TONGQI_SETUP_TOKEN });
  const registration = await call(base, "setup/manifest", "", { binding });
  const { app } = await call(base, "setup/convert", "", {
    binding,
    state: registration.state,
    code: randomUUID(),
  });
  assert.equal(app.githubId, 731);
  const { state } = await call(base, "setup/authorize", "", { binding });
  const admin = await call(base, "setup/finish", "", { binding, state, code: randomUUID() });
  assert.deepEqual(await call(base, "list_projects", admin.token, {}), { projects: [] });
  await call(base, "set_hub_user", admin.token, { githubId: app.githubId, ownerId: 732, allow: true });
  await call(base, "set_hub_repository", admin.token, {
    ownerId: 732,
    installationId: 733,
    repoId: 734,
    allow: true,
  });
  await call(base, "logout", admin.token, {});
  return admin.userId;
}

async function githubLogin(base, userId) {
  assert.deepEqual(await call(base, "setup/status", "", {}), { phase: "configured" });
  const { state, binding } = await call(base, "start_github_login", "", {});
  const login = await call(base, "finish_github_login", "", { binding, state, code: randomUUID() });
  assert.equal(login.userId, userId);
  const status = await call(base, "github_status", login.token, {});
  assert.ok(status.admin && status.githubId === 731);
  const refreshed = await call(base, "refresh_github", login.token, {});
  assert.equal(refreshed.complete, true);
  return login;
}

async function write(base, file) {
  await waitReady(base);
  const suffix = randomBytes(6).toString("hex");
  const repo = "accept/atlas";
  const projectName = repo;
  const scopePath = "src/ext-" + suffix + ".ts";
  const taskTitle = "外部MySQL写入-" + suffix;
  const messageText = "外部MySQL持久化验收-" + suffix;
  const userId = await install(base);
  const login = await githubLogin(base, userId);
  const { projects } = await call(base, "list_projects", login.token, {});
  assert.equal(projects.length, 1);
  const { projectId } = projects[0];
  const opened = await call(base, "open_session", login.token, {
    projectId,
    device: "lab-ext",
    harness: "DSH",
  });
  const scopes = [{ repo, path: scopePath, kind: "file" }];
  const started = await call(base, "start_task", opened.token, {
    projectId,
    requestId: randomUUID(),
    title: taskTitle,
    planned: scopes,
  });
  const taskId = started.task.taskId;
  await call(base, "update_scope", opened.token, {
    projectId,
    requestId: randomUUID(),
    taskId,
    source: "actual",
    scopes,
  });
  const message = await call(base, "send_message", opened.token, {
    projectId,
    requestId: randomUUID(),
    kind: "fyi",
    text: messageText,
  });
  const context = await call(base, "get_context", opened.token, { projectId });
  assert.equal(context.project.name, projectName);
  const task = context.tasks.find((item) => item.taskId === taskId);
  assert.ok(task, "created task must be readable");
  assert.equal(task.title, taskTitle);
  assert.deepEqual(task.planned, scopes);
  assert.deepEqual(task.actual, scopes);
  assert.ok(
    context.messages.some((item) => item.messageId === message.messageId && item.text === messageText),
  );
  const state = { userId, projectId, projectName, repo, scopePath, taskId, taskTitle, messageText };
  writeFileSync(file, JSON.stringify(state) + "\n", { mode: 0o600 });
  console.log("write and read verified");
}

async function verify(base, file) {
  const state = JSON.parse(readFileSync(file, "utf8"));
  await waitReady(base);
  const login = await githubLogin(base, state.userId);
  const listed = await call(base, "list_projects", login.token, {});
  assert.ok(
    listed.projects.some((item) => item.projectId === state.projectId && item.name === state.projectName),
    "project must survive restart",
  );
  const opened = await call(base, "open_session", login.token, {
    projectId: state.projectId,
    device: "lab-ext",
    harness: "DSH",
  });
  const context = await call(base, "get_context", opened.token, { projectId: state.projectId });
  const task = context.tasks.find((item) => item.taskId === state.taskId);
  assert.ok(task, "task must survive restart");
  assert.equal(task.title, state.taskTitle);
  const scope = { repo: state.repo, path: state.scopePath, kind: "file" };
  assert.deepEqual(task.planned, [scope]);
  assert.deepEqual(task.actual, [scope]);
  assert.ok(
    context.messages.some((item) => item.text === state.messageText),
    "message must survive restart",
  );
  const afterTitle = state.taskTitle + "-after-restart";
  const afterScope = { ...scope, path: state.scopePath.replace(/\.ts$/, "-after.ts") };
  const created = await call(base, "start_task", opened.token, {
    projectId: state.projectId,
    requestId: randomUUID(),
    title: afterTitle,
    planned: [afterScope],
  });
  const after = await call(base, "get_context", opened.token, { projectId: state.projectId });
  assert.ok(after.tasks.some((item) => item.taskId === state.taskId));
  assert.ok(after.tasks.some((item) => item.taskId === created.task.taskId && item.title === afterTitle));
  console.log("restart persistence and write verified");
}

if (mode === "write") await write(origin, statePath);
else if (mode === "verify") await verify(origin, statePath);
else throw Error("unknown mode: " + mode);
