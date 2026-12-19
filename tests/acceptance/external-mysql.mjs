import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [mode, origin, statePath] = process.argv.slice(2);
if (!mode || !origin || !statePath) {
  throw Error("usage: external-mysql.mjs <write|verify> <origin> <state-file>");
}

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
  const response = await fetch(base + "/v1/" + op, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => undefined);
  if (response.status !== 200) {
    throw Error(`${op} failed with HTTP ${response.status}${data?.error?.code ? " " + data.error.code : ""}`);
  }
  return data;
}

async function write(base, file) {
  await waitReady(base);
  const suffix = randomBytes(6).toString("hex");
  const username = "extuser" + suffix;
  const password = randomBytes(24).toString("hex");
  const projectName = "外部MySQL验收-" + suffix;
  const repo = "accept/ext-" + suffix;
  const scopePath = "src/ext-" + suffix + ".ts";
  const taskTitle = "外部MySQL写入-" + suffix;
  const messageText = "外部MySQL持久化验收-" + suffix;
  const registered = await call(base, "register", "", { username, password });
  assert.ok(registered.userId);
  const login = await call(base, "login", "", { username, password });
  assert.equal(login.userId, registered.userId);
  const project = await call(base, "create_project", login.token, { name: projectName });
  const projectId = project.projectId;
  await call(base, "add_repo", login.token, { projectId, requestId: randomUUID(), repo });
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
  assert.ok(context.messages.some((item) => item.messageId === message.messageId && item.text === messageText));
  const state = { username, password, projectId, projectName, repo, scopePath, taskId, taskTitle, messageText };
  writeFileSync(file, JSON.stringify(state) + "\n", { mode: 0o600 });
  console.log("write and read verified");
}

async function verify(base, file) {
  const state = JSON.parse(readFileSync(file, "utf8"));
  await waitReady(base);
  const login = await call(base, "login", "", { username: state.username, password: state.password });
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
  assert.ok(context.messages.some((item) => item.text === state.messageText), "message must survive restart");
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
