"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useServerInsertedHTML } from "next/navigation";
import {
  createDOMRenderer,
  FluentProvider,
  RendererProvider,
  renderToStyleElements,
  SSRProvider
} from "@fluentui/react-components";
import { PersistentShell } from "./shell/PersistentShell";
import {
  isThemePreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  tongqiDarkTheme,
  tongqiLightTheme,
  type ResolvedTheme,
  type ThemePreference
} from "@/lib/theme";

export type { ThemePreference, ResolvedTheme };

interface ThemeContextValue {
  preference: ThemePreference;
  mode: ResolvedTheme;
  setPreference: (pref: ThemePreference) => void;
  toggleTheme: () => void;
}

const ThemeModeContext = createContext<ThemeContextValue>({
  preference: "system",
  mode: "light",
  setPreference: () => {},
  toggleTheme: () => {}
});

export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeModeContext);
}

function applyDocumentTheme(mode: ResolvedTheme) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.style.colorScheme = mode;
}

export function FluentProviderShell({ children }: { children: React.ReactNode }) {
  const [renderer] = useState(() => createDOMRenderer());
  const didRenderRef = useRef(false);

  // SSR-safe defaults; hydrated from localStorage & matchMedia in useEffect.
  const [preference, setPreferenceState] = useState<ThemePreference>("system");
  const [systemPrefersDark, setSystemPrefersDark] = useState(false);
  const [themeReady, setThemeReady] = useState(false);

  useServerInsertedHTML(() => {
    if (didRenderRef.current) return null;
    didRenderRef.current = true;
    return <>{renderToStyleElements(renderer)}</>;
  });

  useEffect(() => {
    let initialPref: ThemePreference = "system";
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (isThemePreference(saved)) {
        initialPref = saved;
      }
    } catch {
      // Ignore storage access errors (private browsing / restricted iframes).
    }

    const media = window.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
    const initialDark = media?.matches ?? false;

    setPreferenceState(initialPref);
    setSystemPrefersDark(initialDark);
    applyDocumentTheme(resolveTheme(initialPref, initialDark));
    setThemeReady(true);

    const onMediaChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches);
    };

    const onStorageChange = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      if (isThemePreference(event.newValue)) {
        setPreferenceState(event.newValue);
      } else if (event.newValue === null) {
        setPreferenceState("system");
      }
    };

    if (media) {
      if (typeof media.addEventListener === "function") {
        media.addEventListener("change", onMediaChange);
      } else if (typeof media.addListener === "function") {
        media.addListener(onMediaChange);
      }
    }
    window.addEventListener("storage", onStorageChange);

    return () => {
      if (media) {
        if (typeof media.removeEventListener === "function") {
          media.removeEventListener("change", onMediaChange);
        } else if (typeof media.removeListener === "function") {
          media.removeListener(onMediaChange);
        }
      }
      window.removeEventListener("storage", onStorageChange);
    };
  }, []);

  const mode = useMemo<ResolvedTheme>(
    () => resolveTheme(preference, systemPrefersDark),
    [preference, systemPrefersDark]
  );

  // Keep DOM attributes synchronized only after hydration has read localStorage,
  // avoiding a brief flash back to light before the initial preference loads.
  useEffect(() => {
    if (!themeReady) return;
    applyDocumentTheme(mode);
  }, [mode, themeReady]);

  const setPreference = useCallback((pref: ThemePreference) => {
    setPreferenceState(pref);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch {
      // Ignore storage persistence errors.
    }
    const sysDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? false;
    setSystemPrefersDark(sysDark);
    applyDocumentTheme(resolveTheme(pref, sysDark));
  }, []);

  const toggleTheme = useCallback(() => {
    setPreference(mode === "dark" ? "light" : "dark");
  }, [mode, setPreference]);

  const themeCtx = useMemo<ThemeContextValue>(
    () => ({
      preference,
      mode,
      setPreference,
      toggleTheme
    }),
    [preference, mode, setPreference, toggleTheme]
  );

  const theme = useMemo(() => ({
    ...(mode === "dark" ? tongqiDarkTheme : tongqiLightTheme),
    fontFamilyBase: "var(--tq-font)",
    colorNeutralForeground1: "var(--tq-text)",
    colorNeutralForeground2: "var(--tq-text-secondary)",
    colorNeutralForeground3: "var(--tq-text-muted)",
    colorNeutralBackground1: "var(--tq-surface)",
    colorNeutralBackground1Hover: "var(--tq-surface-hover)",
    colorNeutralStroke1: "var(--tq-border-strong)",
    colorBrandBackground: "var(--tq-accent)",
    colorBrandBackgroundHover: "var(--tq-accent-hover)",
    colorBrandBackgroundPressed: "var(--tq-accent)",
    colorNeutralForegroundOnBrand: mode === "dark" ? "#121629" : "#fff",
    colorStrokeFocus2: "var(--tq-focus)",
    borderRadiusMedium: "6px",
    borderRadiusLarge: "10px"
  }), [mode]);

  return (
    <RendererProvider renderer={renderer}>
      <SSRProvider>
        <ThemeModeContext.Provider value={themeCtx}>
          <FluentProvider
            theme={theme}
            style={{
              minHeight: "100vh",
              backgroundColor: "var(--tq-bg)",
              color: "var(--tq-text)"
            }}
          >
            <a href="#main-content" className="skip-link">
              跳到主内容
            </a>
            <PersistentShell>{children}</PersistentShell>
          </FluentProvider>
        </ThemeModeContext.Provider>
      </SSRProvider>
    </RendererProvider>
  );
}
