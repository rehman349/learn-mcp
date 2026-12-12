import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { PlanUsage } from "../src/PlanUsage";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsage />
  </StrictMode>,
);
