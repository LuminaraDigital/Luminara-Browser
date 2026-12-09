import React, { useCallback, useEffect, useRef, useState } from "react";
import { LuminaraLogo } from "./LuminaraLogo";

interface SplashScreenProps {
  ready: boolean;
  visible: boolean;
  onDismiss: () => void;
  spaceName?: string;
  botCount?: number;
}

export function SplashScreen({
  ready,
  visible,
  onDismiss,
  spaceName = "Research",
  botCount = 4
}: SplashScreenProps): React.JSX.Element | null {
  const [exiting, setExiting] = useState(false);
  const dismissTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);

  const beginExit = useCallback(() => {
    setExiting(true);
    if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setExiting(false);
      onDismiss();
    }, 260);
  }, [onDismiss]);

  useEffect(() => {
    if (!visible) {
      setExiting(false);
      return;
    }
    if (!ready) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const holdMs = reducedMotion ? 180 : 1100;

    if (dismissTimerRef.current !== null) window.clearTimeout(dismissTimerRef.current);
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      beginExit();
    }, holdMs);

    return () => {
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [visible, ready, beginExit]);

  useEffect(() => {
    if (!visible || !ready) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        beginExit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, ready, beginExit]);

  if (!visible) return null;

  const statusText = ready
    ? `Privacy Shield & ${botCount} PiBot teammates ready in ${spaceName}`
    : "Initializing private Spaces and Privacy Shield...";

  return (
    <div
      className={`lum-splash ${ready ? "is-ready" : ""} ${exiting ? "is-exiting" : ""}`}
      role="status"
      aria-live="polite"
      aria-label="Loading Luminara Browser"
      onClick={() => {
        if (ready) beginExit();
      }}
    >
      <div className="lum-splash-card" onClick={(e) => e.stopPropagation()}>
        <LuminaraLogo
          size={112}
          variant="splash"
          animated
          interactive
          ariaLabel="Luminara Browser emblem"
          title="Move cursor to tilt or click to pulse"
          onClick={(e) => e.stopPropagation()}
        />

        <div className="lum-splash-brand">
          <h1 className="lum-splash-title">Luminara Browser</h1>
          <p className="lum-splash-subtitle">Calm Spatial OS · Private AI Co-Browsing</p>
        </div>

        <div className="lum-splash-progress" aria-hidden="true">
          <div className="lum-splash-progress-fill" />
        </div>

        <span className="kicker">{statusText}</span>

        {ready && (
          <button
            type="button"
            className="btn-ghost lum-splash-hint"
            onClick={beginExit}
          >
            Enter workspace
          </button>
        )}
      </div>
    </div>
  );
}
