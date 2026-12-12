import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { StockTable } from "../src/StockTable";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>
);
