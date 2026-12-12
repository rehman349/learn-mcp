import { useCallback, useEffect, useRef, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";
import { extractStructuredPayload, extractToolErrorMessage } from "./format";

export type CallToolOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; message: string };

export interface UseStockroomAppState<TData, TArgs = Record<string, unknown>> {
  app: App | null;
  isConnected: boolean;
  connectionError: string | null;
  theme: "light" | "dark";
  data: TData | null;
  toolArgs: TArgs | null;
  toolError: string | null;
  isLoadingTool: boolean;
  isCancelled: boolean;
  safeAreaInsets: { top: number; right: number; bottom: number; left: number };
  setData: (next: TData | null) => void;
  setToolError: (msg: string | null) => void;
  invokeTool: <TResult>(
    name: string,
    args: Record<string, unknown>,
  ) => Promise<CallToolOutcome<TResult>>;
}

export function useStockroomApp<TData, TArgs = Record<string, unknown>>(
  widgetName: string,
): UseStockroomAppState<TData, TArgs> {
  const [data, setData] = useState<TData | null>(null);
  const [toolArgs, setToolArgs] = useState<TArgs | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [isLoadingTool, setIsLoadingTool] = useState<boolean>(true);
  const [isCancelled, setIsCancelled] = useState<boolean>(false);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(
    undefined,
  );
  const appRef = useRef<App | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name: widgetName, version: "0.1.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      appRef.current = createdApp;

      createdApp.ontoolinputpartial = (params) => {
        setIsCancelled(false);
        setIsLoadingTool(true);
        if (params.arguments) {
          setToolArgs(params.arguments as TArgs);
        }
      };

      createdApp.ontoolinput = (params) => {
        setIsCancelled(false);
        setIsLoadingTool(true);
        if (params.arguments) {
          setToolArgs(params.arguments as TArgs);
        }
      };

      createdApp.ontoolresult = (result) => {
        setIsLoadingTool(false);
        setIsCancelled(false);
        if (result.isError) {
          setToolError(extractToolErrorMessage(result));
          return;
        }
        const parsed = extractStructuredPayload<TData>(result);
        if (parsed) {
          setToolError(null);
          setData(parsed);
        } else {
          setToolError("Received an unexpected response format from the server.");
        }
      };

      createdApp.ontoolcancelled = () => {
        setIsLoadingTool(false);
        setIsCancelled(true);
      };

      createdApp.onhostcontextchanged = (nextCtx) => {
        setHostContext((prev) => ({ ...prev, ...nextCtx }));
      };

      createdApp.onerror = (err) => {
        setToolError(err.message || "Widget communication error.");
      };
    },
  });

  useEffect(() => {
    if (isConnected && app) {
      setHostContext(app.getHostContext());
    }
  }, [isConnected, app]);

  useHostStyles(app, hostContext ?? app?.getHostContext());
  const theme = useDocumentTheme();

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const invokeTool = useCallback(
    async <TResult,>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<CallToolOutcome<TResult>> => {
      const currentApp = appRef.current ?? app;
      if (!currentApp) {
        return { ok: false, message: "Widget is not connected to the host yet." };
      }
      try {
        const res = await currentApp.callServerTool({
          name,
          arguments: args,
        });
        if (res.isError) {
          return { ok: false, message: extractToolErrorMessage(res) };
        }
        const parsed = extractStructuredPayload<TResult>(res);
        if (!parsed) {
          return {
            ok: false,
            message: "Server returned a response without structured data.",
          };
        }
        return { ok: true, data: parsed };
      } catch (err) {
        return {
          ok: false,
          message:
            err instanceof Error ? err.message : "Failed to call server tool.",
        };
      }
    },
    [app],
  );

  const insets = hostContext?.safeAreaInsets ?? {
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  };

  return {
    app,
    isConnected,
    connectionError: error ? error.message : null,
    theme,
    data,
    toolArgs,
    toolError,
    isLoadingTool,
    isCancelled,
    safeAreaInsets: insets,
    setData,
    setToolError,
    invokeTool,
  };
}
