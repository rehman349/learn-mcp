import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { ReportView } from "../src/ReportView";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReportView />
  </StrictMode>,
);
