function LoadingRows({ label }: { label: string }) {
  return (
    <div role="status" className="tq-stack-lg" style={{ padding: "32px 16px" }}>
      <span className="sr-only">{label}</span>
      {[28, 80, 65, 72].map(width => (
        <div key={width} className="tq-skeleton" style={{ width: width + "%", height: 18 }} />
      ))}
    </div>
  );
}

export function AppInitSkeleton() {
  return <LoadingRows label="正在检查登录状态" />;
}

export function ProjectsLoadingSkeleton() {
  return <LoadingRows label="正在载入仓库" />;
}

export function WorkspaceSnapshotSkeleton() {
  return <LoadingRows label="正在载入项目动态" />;
}
