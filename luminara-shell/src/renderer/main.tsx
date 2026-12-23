import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/topbar.css";
import "./styles/views.css";
import "./styles/stack-card.css";
import "./styles/logo.css";
import { App } from "./App";
import "./styles/horizon.css";
import "./styles/machine.css";
import "./styles/rea.css";
import "./styles/desktop.css";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
