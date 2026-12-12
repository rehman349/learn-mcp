import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { DataTable } from "../src/DataTable";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DataTable />
  </StrictMode>,
);
