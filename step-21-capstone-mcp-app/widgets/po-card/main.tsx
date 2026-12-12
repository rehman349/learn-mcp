import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { PurchaseOrderCard } from "../src/PurchaseOrderCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PurchaseOrderCard />
  </StrictMode>
);
