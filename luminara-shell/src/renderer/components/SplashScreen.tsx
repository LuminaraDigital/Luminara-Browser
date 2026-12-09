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
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const enterBtnRef = useRef<HTMLButtonElement | null>(null);

  const cancelAutoDismiss = useCallback(() => {
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, []);

  const beginExit = useCallback(() => {
    cancelAutoDismiss();
    setExiting(true);
    if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setExiting(false);
      previousFocusRef.current?.focus();
      onDismiss();
    }, 260);
  }, [cancelAutoDismiss, onDismiss]);

  useEffect(() => {
    if (visible) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
  }, [visible]);

  useEffect(() => {
    if (!visible) {
      setExiting(false);
      return;
    }
    if (!ready) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const holdMs = reducedMotion ? 180 : 1100;

    cancelAutoDismiss();
    dismissTimerRef.current = window.setTimeout(() => {
      dismissTimerRef.current = null;
      beginExit();
    }, holdMs);

    return () => {
      cancelAutoDismiss();
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
    };
  }, [visible, ready, beginExit, cancelAutoDismiss]);

  useEffect(() => {
    if (!visible || !ready) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        beginExit();
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        if (e.target instanceof Element && e.target.closest("button, a, input, [role='button']")) return;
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
      role="dialog"
      aria-modal="true"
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
          onClick={(e) => {
            e.stopPropagation();
            cancelAutoDismiss();
          }}
        />

        <div className="lum-splash-brand">
          <h1 className="lum-splash-title">Luminara Browser</h1>
          <p className="lum-splash-subtitle">Calm Spatial OS · Private AI Co-Browsing</p>
        </div>

        <div className="lum-splash-progress" aria-hidden="true">
          <div className="lum-splash-progress-fill" />
        </div>

        <span className="kicker" role="status" aria-live="polite">{statusText}</span>

        {ready && (
          <button
            ref={enterBtnRef}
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
