import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { InventoryKpiCard } from "../src/InventoryKpiCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <InventoryKpiCard />
  </StrictMode>
);
