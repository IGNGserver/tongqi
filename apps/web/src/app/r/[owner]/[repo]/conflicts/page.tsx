"use client";

import React, { Suspense, use } from "react";
import { AuthGate } from "@/components/shell/AuthGate";
import { RepoWorkspaceClient } from "@/components/shell/RepoWorkspaceClient";
import { WorkspaceSnapshotSkeleton } from "@/components/BentoSkeleton";

export default function RepoConflictsPage({
  params
}: {
  params: Promise<{ owner: string; repo: string }>;
}) {
  const { owner, repo } = use(params);
  return (
    <AuthGate>
      <Suspense fallback={<WorkspaceSnapshotSkeleton />}>
        <RepoWorkspaceClient owner={owner} repoName={repo} tab="conflicts" />
      </Suspense>
    </AuthGate>
  );
}
