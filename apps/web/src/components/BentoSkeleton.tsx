import React from "react";

function KpiRowSkeleton() {
  return (
    <div className="tq-bento-grid" aria-hidden="true">
      {[0, 1, 2, 3].map((idx) => (
        <div
          key={idx}
          className="tq-skeleton-card tq-col-3"
          style={{ display: "flex", flexDirection: "column", gap: 12, minHeight: 112 }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "44%", height: 12 }} />
            <div className="tq-skeleton" style={{ width: 28, height: 28, borderRadius: 9999 }} />
          </div>
          <div className="tq-skeleton tq-skeleton-line" style={{ width: "36%", height: 28, borderRadius: 8 }} />
          <div className="tq-skeleton tq-skeleton-line" style={{ width: "62%", height: 11 }} />
        </div>
      ))}
    </div>
  );
}

function BentoPanelsSkeleton() {
  return (
    <div className="tq-bento-grid" aria-hidden="true">
      <div
        className="tq-skeleton-card tq-col-7"
        style={{ display: "flex", flexDirection: "column", gap: 14, minHeight: 220 }}
      >
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "34%", height: 16 }} />
        <div className="tq-skeleton" style={{ width: "100%", height: 52, borderRadius: 12 }} />
        <div className="tq-skeleton" style={{ width: "100%", height: 52, borderRadius: 12 }} />
        <div className="tq-skeleton" style={{ width: "86%", height: 14 }} />
      </div>

      <div
        className="tq-skeleton-card tq-col-5"
        style={{ display: "flex", flexDirection: "column", gap: 14, minHeight: 220 }}
      >
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "46%", height: 16 }} />
        <div className="tq-skeleton" style={{ width: "100%", height: 64, borderRadius: 12 }} />
        <div className="tq-skeleton" style={{ width: "100%", height: 64, borderRadius: 12 }} />
      </div>

      <div
        className="tq-skeleton-card tq-col-6"
        style={{ display: "flex", flexDirection: "column", gap: 12, minHeight: 168 }}
      >
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "38%", height: 16 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "92%", height: 13 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "78%", height: 13 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "84%", height: 13 }} />
      </div>

      <div
        className="tq-skeleton-card tq-col-6"
        style={{ display: "flex", flexDirection: "column", gap: 12, minHeight: 168 }}
      >
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "32%", height: 16 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "95%", height: 13 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "72%", height: 13 }} />
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "88%", height: 13 }} />
      </div>
    </div>
  );
}

/**
 * Full-page Bento skeleton displayed while client auth state hydrates.
 */
export function AppInitSkeleton() {
  return (
    <div className="tq-shell" role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">正在初始化同契协作看板…</span>

      <div className="tq-topbar" aria-hidden="true">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div className="tq-skeleton" style={{ width: 28, height: 28, borderRadius: 9 }} />
          <div className="tq-skeleton tq-skeleton-line" style={{ width: 120, height: 16 }} />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div className="tq-skeleton" style={{ width: 168, height: 32, borderRadius: 9999 }} />
          <div className="tq-skeleton" style={{ width: 88, height: 32, borderRadius: 9999 }} />
          <div className="tq-skeleton" style={{ width: 32, height: 32, borderRadius: 9999 }} />
        </div>
      </div>

      <div className="tq-body" aria-hidden="true">
        <aside className="tq-nav">
          {[72, 64, 58, 68, 64, 62, 74].map((w, idx) => (
            <div
              key={idx}
              style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px" }}
            >
              <div className="tq-skeleton" style={{ width: 18, height: 18, borderRadius: 6 }} />
              <div className="tq-skeleton tq-skeleton-line" style={{ width: `${w}%`, height: 13 }} />
            </div>
          ))}
        </aside>

        <div className="tq-main" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 4 }}>
            <div className="tq-skeleton tq-skeleton-line" style={{ width: 180, height: 22 }} />
            <div className="tq-skeleton tq-skeleton-line" style={{ width: 280, height: 13 }} />
          </div>
          <KpiRowSkeleton />
          <BentoPanelsSkeleton />
        </div>
      </div>
    </div>
  );
}

/**
 * Bento skeleton displayed while the accessible project list is loading.
 */
export function ProjectsLoadingSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      style={{ display: "flex", flexDirection: "column", gap: 16 }}
    >
      <span className="sr-only">正在加载项目列表…</span>

      <div
        className="tq-skeleton-card"
        aria-hidden="true"
        style={{ display: "flex", flexDirection: "column", gap: 14 }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div className="tq-skeleton tq-skeleton-line" style={{ width: 200, height: 18 }} />
          <div className="tq-skeleton" style={{ width: 96, height: 30, borderRadius: 9999 }} />
        </div>
        <div className="tq-skeleton tq-skeleton-line" style={{ width: "68%", height: 13 }} />
      </div>

      <div className="tq-bento-grid" aria-hidden="true">
        {[0, 1, 2].map((idx) => (
          <div
            key={idx}
            className="tq-skeleton-card tq-col-4"
            style={{ display: "flex", flexDirection: "column", gap: 12, minHeight: 132 }}
          >
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "52%", height: 15 }} />
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "86%", height: 12 }} />
            <div className="tq-skeleton tq-skeleton-line" style={{ width: "66%", height: 12 }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Bento skeleton matching the 12-column Overview KPI + panel grid while loading a snapshot.
 */
export function WorkspaceSnapshotSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      style={{ display: "flex", flexDirection: "column", gap: 16 }}
    >
      <span className="sr-only">正在拉取项目快照…</span>
      <KpiRowSkeleton />
      <BentoPanelsSkeleton />
    </div>
  );
}
