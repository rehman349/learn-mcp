import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { KpiCard } from "../src/KpiCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiCard />
  </StrictMode>,
);
