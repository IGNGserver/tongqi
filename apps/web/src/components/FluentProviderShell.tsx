"use client";

import React, { createContext, useContext, useMemo, useRef, useState } from "react";
import { useServerInsertedHTML } from "next/navigation";
import {
  createDOMRenderer,
  FluentProvider,
  RendererProvider,
  renderToStyleElements,
  SSRProvider,
  webDarkTheme,
  webLightTheme
} from "@fluentui/react-components";

interface ThemeContextValue {
  mode: "light" | "dark";
  toggleTheme: () => void;
}

const ThemeModeContext = createContext<ThemeContextValue>({
  mode: "light",
  toggleTheme: () => {}
});

export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeModeContext);
}

export function FluentProviderShell({ children }: { children: React.ReactNode }) {
  const [renderer] = useState(() => createDOMRenderer());
  const didRenderRef = useRef(false);
  const [mode, setMode] = useState<"light" | "dark">("light");

  useServerInsertedHTML(() => {
    if (didRenderRef.current) return null;
    didRenderRef.current = true;
    return <>{renderToStyleElements(renderer)}</>;
  });

  const themeCtx = useMemo<ThemeContextValue>(
    () => ({
      mode,
      toggleTheme: () => setMode((prev) => (prev === "light" ? "dark" : "light"))
    }),
    [mode]
  );

  return (
    <RendererProvider renderer={renderer}>
      <SSRProvider>
        <ThemeModeContext.Provider value={themeCtx}>
          <FluentProvider
            theme={mode === "light" ? webLightTheme : webDarkTheme}
            style={{
              minHeight: "100vh",
              backgroundColor: "var(--colorNeutralBackground2)"
            }}
          >
            <a href="#main-content" className="skip-link">
              跳到主内容
            </a>
            {children}
          </FluentProvider>
        </ThemeModeContext.Provider>
      </SSRProvider>
    </RendererProvider>
  );
}
