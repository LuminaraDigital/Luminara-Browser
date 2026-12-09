import React, { useCallback, useEffect, useRef, useState } from "react";
import luminaraLogoPng from "../assets/luminara-logo.png";

export type LuminaraLogoVariant = "mark" | "hero" | "splash";

export interface LuminaraLogoProps {
  size?: number;
  variant?: LuminaraLogoVariant;
  animated?: boolean;
  interactive?: boolean;
  coPresenceActive?: boolean;
  onClick?: (event: React.MouseEvent<HTMLElement>) => void;
  title?: string;
  ariaLabel?: string;
  className?: string;
}

export function LuminaraLogo({
  size = 24,
  variant = "mark",
  animated = false,
  interactive = true,
  coPresenceActive = false,
  onClick,
  title,
  ariaLabel = "Luminara Browser",
  className = ""
}: LuminaraLogoProps): React.JSX.Element {
  const hostRef = useRef<HTMLElement | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const [pulsing, setPulsing] = useState(false);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
    };
  }, []);

  const triggerPulse = useCallback(() => {
    setPulsing(false);
    window.requestAnimationFrame(() => setPulsing(true));
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    pulseTimerRef.current = window.setTimeout(() => {
      setPulsing(false);
      pulseTimerRef.current = null;
    }, 620);
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!interactive || !hostRef.current) return;
      const rect = hostRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      const maxTilt = variant === "mark" ? 11 : 15;
      hostRef.current.style.setProperty("--tilt-x", `${(-ny * maxTilt).toFixed(2)}deg`);
      hostRef.current.style.setProperty("--tilt-y", `${(nx * maxTilt).toFixed(2)}deg`);
      hostRef.current.style.setProperty("--sheen-x", `${((nx + 1) * 50).toFixed(1)}%`);
      hostRef.current.style.setProperty("--sheen-y", `${((ny + 1) * 50).toFixed(1)}%`);
    },
    [interactive, variant]
  );

  const handlePointerLeave = useCallback(() => {
    if (!hostRef.current) return;
    hostRef.current.style.setProperty("--tilt-x", "0deg");
    hostRef.current.style.setProperty("--tilt-y", "0deg");
    hostRef.current.style.setProperty("--sheen-x", "50%");
    hostRef.current.style.setProperty("--sheen-y", "35%");
  }, []);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (interactive) triggerPulse();
      onClick?.(e);
    },
    [interactive, triggerPulse, onClick]
  );

  const isAnimated = animated || variant === "splash";
  const classes = [
    "lum-logo",
    `lum-logo--${variant}`,
    isAnimated ? "is-animated" : "",
    coPresenceActive ? "is-copresence" : "",
    pulsing ? "is-pulsing" : "",
    className
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <span className="lum-logo-stage">
      <span className="lum-logo-glow" aria-hidden="true" />
      <svg className="lum-logo-orbit" viewBox="0 0 120 120" fill="none" aria-hidden="true">
        <g className="lum-logo-orbit-ring">
          <circle
            cx="60"
            cy="60"
            r="52"
            stroke="var(--lum-halo)"
            strokeOpacity="0.34"
            strokeWidth="1.4"
            strokeDasharray="10 8"
          />
          <circle cx="60" cy="8" r="2.6" fill="var(--lum-halo)" />
          <path d="M60 2v6M60 112v6M2 60h6M112 60h6" stroke="var(--lum-halo)" strokeOpacity="0.45" strokeWidth="1.2" strokeLinecap="round" />
        </g>
      </svg>
      <img className="lum-logo-img" src={luminaraLogoPng} alt="" draggable={false} />
      <span className="lum-logo-sheen" aria-hidden="true" />
      <span className="lum-logo-ripple" aria-hidden="true" />
    </span>
  );

  const style: React.CSSProperties = { width: size, height: size };

  if (onClick) {
    return (
      <button
        ref={(el) => {
          hostRef.current = el;
        }}
        type="button"
        className={classes}
        style={style}
        title={title}
        aria-label={ariaLabel}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onClick={handleClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      ref={(el) => {
        hostRef.current = el;
      }}
      className={classes}
      style={style}
      title={title}
      aria-hidden={interactive ? undefined : true}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={interactive ? handleClick : undefined}
    >
      {content}
    </span>
  );
}
