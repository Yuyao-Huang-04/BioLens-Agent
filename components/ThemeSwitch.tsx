"use client";

import { Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  system.addEventListener("change", onChange);
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => {
    observer.disconnect();
    system.removeEventListener("change", onChange);
  };
}

function currentTheme() {
  return document.documentElement.dataset.theme ??
    (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

export function ThemeSwitch() {
  const current = useSyncExternalStore(subscribe, currentTheme, () => undefined);
  return (
    <div role="group" aria-label="外观" className="theme-switch">
      {(["light", "dark"] as const).map((theme) => {
        const Icon = theme === "light" ? Sun : Moon;
        const label = theme === "light" ? "浅色模式" : "深色模式";
        return (
          <button
            type="button"
            key={theme}
            title={label}
            aria-label={label}
            aria-pressed={current === theme}
            onClick={() => {
              document.documentElement.dataset.theme = theme;
              try {
                localStorage.setItem("biolens.theme", theme);
              } catch {
                // The active page still works when storage is blocked.
              }
            }}
          >
            <Icon size={17} />
          </button>
        );
      })}
    </div>
  );
}
