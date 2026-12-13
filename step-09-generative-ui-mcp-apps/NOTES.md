https://learn-mcp-step-09.ikhansahab23.workers.dev/mcp

**Done when:** Three fixed React MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`) built solely with standard `@modelcontextprotocol/ext-apps` APIs compile to self-contained `ui://stockroom/*.html` resources (`text/html;profile=mcp-app`), render in Claude and ChatGPT with text fallbacks and host theming, enforce strict tenant isolation across every `callServerTool` callback, pass `npm run build:widgets`, `npm run typecheck`, `npm test`, and `npm run eval:retrieval:ci`, and deploy live to `https://learn-mcp-step-09.ikhansahab23.workers.dev/mcp`.

## Book Lesson 20.10: Fixed Screens vs Approved Parts vs Open HTML

| Approach | Step | How the screen is built | Trust and safety boundary |
| --- | --- | --- | --- |
| **Fixed screens** | Step 09 (this step) | The server ships fixed, pre-audited React widgets (`OrdersTable`, `SalesChart`, `OrderForm`). The model chooses which tool to invoke and supplies structured arguments; the widget renders real tenant data. | Highest safety and predictability. No model-authored HTML/JS can execute; strict CSP blocks external scripts and network requests. |
| **Approved-parts composition** | Step 19 and Step 21 | The model composes a screen dynamically from a server-approved catalog of parts (KPI cards, charts, tables) validated against a strict server schema before rendering. | Safe generative layout flexibility without arbitrary code execution, because every component and field is server-validated. |
| **Open HTML** | Out of scope | The model writes arbitrary HTML/CSS/JS at runtime. | Hard to keep safe against XSS, broken CSP, inconsistent accessibility, and prompt-injected UI actions; excluded by `AGENTS.md`. |

## Widget Bundle Sizes, Payload Budget, CSP, Accessibility, and Theming

### Self-Contained Widget Bundles (`npm run build:widgets`)

| Widget | Resource URI | MIME Type | Compiled Size | Primary Tool | Callback Tools |
| --- | --- | --- | --- | --- | --- |
| `OrdersTable` | `ui://stockroom/orders-table.html` | `text/html;profile=mcp-app` | `552,814` bytes (`539.86 KB`) | `list_orders` | `list_orders`, `get_order` |
| `SalesChart` | `ui://stockroom/sales-chart.html` | `text/html;profile=mcp-app` | `552,058` bytes (`539.12 KB`) | `get_sales_summary` | `get_sales_summary` |
| `OrderForm` | `ui://stockroom/order-form.html` | `text/html;profile=mcp-app` | `554,820` bytes (`541.82 KB`) | `open_order_form` | `create_order` |

- **Payload size budget:** `list_orders` and `open_order_form` enforce `MAX_WIDGET_PAYLOAD_BYTES = 130_000` bytes before returning `structuredContent`, trimming rows cleanly and setting `truncated: true` so the host never truncates JSON into an unparseable file-pointer string. Every UI-linked tool also returns a readable plain-text summary in `content[0].text` for non-UI clients (Book Lesson 20.9).
- **Content Security Policy (CSP):** Every `ui://stockroom/*.html` resource is compiled by Vite + `vite-plugin-singlefile` with all React, `@modelcontextprotocol/ext-apps/react`, and CSS assets inlined. Both `resources/list` and `resources/read` declare `_meta.ui.csp` with empty `connectDomains: []`, `resourceDomains: []`, `frameDomains: []`, and `baseUriDomains: []`, plus `prefersBorder: true`.
- **Accessibility:** All widgets use semantic `<main>`, `<header>`, `<table>` with `<th scope="col">`, explicit `<label>` elements, `aria-pressed` segmented toggles, `aria-expanded` and `aria-controls` on expandable order rows, keyboard-focusable SVG bars (`tabIndex={0}`, `role="button"`, `Enter`/`Space` handling, `<title>` tooltips), `aria-live="polite"` loading states, `role="alert"` error banners, `tabular-nums` on figures, and high-contrast `:focus-visible` rings.
- **Light and dark theming:** `widgets/shared/theme.css` defaults to a refined studio light palette and adapts automatically via `useHostStyles(app, hostContext)` and `useDocumentTheme()` from `@modelcontextprotocol/ext-apps/react`, reading standard `--color-*`, `--font-*`, `--border-radius-*`, and `--color-ring-primary` variables while syncing both `.dark` and `[data-theme="dark"]` plus `safeAreaInsets` padding and transparent `html, body` backgrounds.

## Portability Checklist for Claude (Web & Desktop) and ChatGPT

| Check Area | Standard `@modelcontextprotocol/ext-apps` Implementation | Claude (web & Desktop) | ChatGPT (Custom MCP Server) |
| --- | --- | --- | --- |
| **Rendering (`ui://`)** | Self-contained HTML/JS served via `registerAppResource` with `text/html;profile=mcp-app`, `_meta.ui.resourceUri`, and `_meta["ui/resourceUri"]`. | Verified in Claude (`claude.png`, `claude-2.png`, `claude-3.png`); Desktop caches `ui://` resources aggressively, so fully quit and relaunch after server changes. | `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; uses only standard `@modelcontextprotocol/ext-apps` APIs with zero `window.openai` calls. |
| **Theming & Sizing** | `useApp` (`autoResize: true`), `useHostStyles`, `useDocumentTheme`, transparent `body`, `safeAreaInsets`, and studio light/dark CSS tokens. | Expected to adopt Claude light/dark `--color-*` tokens and `Anthropic Sans` via `applyHostFonts`. | Expected to adopt ChatGPT `--color-*` tokens and `system-ui` fallback cleanly without host-specific branches. |
| **Tool Callbacks** | `app.callServerTool` for pagination (`list_orders`), detail expansion (`get_order`), chart switching (`get_sales_summary`), and order submission (`create_order`). | Every callback traverses Better Auth JWT verification, live D1 membership re-check, and `forTenant` Forced RLS. | Identical server-side enforcement; `OrderForm` updates silent context via `app.updateModelContext` after `create_order`. |
| **Error & Fallback States** | Inline `role="alert"` banners, validation messages, `ontoolcancelled` handling, and full text fallbacks in `content[0].text`. | Non-UI hosts or failed iframe loads still display complete text answers from `content[0].text`. | Non-UI hosts display complete text answers; invalid/cross-tenant inputs return clean recoverable tool errors. |

## Verification Evidence

- **Typecheck (`npm run typecheck`):** Passed with 0 errors across Worker TypeScript, React TSX widgets, scripts, and tests.
- **Automated Test & Eval Suite (`npm test`):**
  - `tests/tenancy/helpers.spec.ts`: 6/6 passed.
  - `tests/widgets/mcp-apps.spec.ts`: 1/1 passed verifying `resources/list` and `resources/read` for all 3 `ui://stockroom/*.html` bundles (`text/html;profile=mcp-app`, strict empty CSP, `prefersBorder: true`, zero external URLs, zero `window.openai`, zero tenant data in HTML), tool `_meta.ui.resourceUri` linkage, text fallbacks + `structuredContent`, company currency formatting, `open_order_form` cross-tenant `customerId` rejection, inactive product exclusion, and end-to-end `open_order_form` -> `create_order` -> `list_orders` -> `get_order` isolation.
  - `tests/tenancy/mcp-isolation.spec.ts`: 2/2 passed covering Step 07 and Step 08 multi-tenant isolation, KV scoping, role re-checks, and `pgvector` retrieval.
  - `tests/tenancy/live-neon-tenancy.spec.ts`: 2/2 passed against live `step-09-dev` Neon (`neondb` and `stockroom_enterprise`) confirming Forced RLS, `USING + WITH CHECK`, `TRUNCATE` revoked, and `NOBYPASSRLS`.
  - `npm run eval:retrieval:ci`: 10/10 `found_in_top_3` (`100.0%`), 2/2 `abstention_accuracy` (`100.0%`).
- **Live Edge Smoke Test (`https://learn-mcp-step-09.ikhansahab23.workers.dev/mcp`):**
  - `GET /health` returned HTTP `200` (`service: "learn-mcp-step-09"`, `widgetsCount: 3`, `queryCaching: "disabled"`).
  - Unauthenticated `POST /mcp` returned HTTP `401` with `WWW-Authenticate` RFC 9728 discovery; `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server` returned HTTP `200`.
  - Authenticated live PKCE OAuth check confirmed `tools/list` `_meta.ui.resourceUri` pointers, `resources/list` and `resources/read` for all 3 `ui://` bundles, and live execution of `list_orders`, `get_sales_summary`, and `open_order_form` through Hyperdrive + Forced RLS; temporary smoke user and org cleaned from remote D1.

## Dr. Gilsdorf Self-Grade

- **Round 1 Refinements:**
  1. Widened `SalesChartApp.tsx` currency column (`barTrackWidth = 285`) and truncated SVG sublabels at 32 characters so wide currencies (such as `PKR`) and long SKU/category sublabels never collide with chart bars.
  2. Added `widgets/vite-env.d.ts` and widened `extractStructuredPayload` input typing in `widgets/shared/format.ts` so TypeScript 7 strict checking passes cleanly without `any`.
  3. Verified zero inline comments, zero emojis, zero `window.openai` calls, zero secrets in tracked files, and zero modifications to bootcamp-owned files.
- **Final Grades:**
  - **Correctness: 9.6/10** — `npm run build:widgets`, `npm run typecheck`, `npm test` (9 Workers tests, 2 live Neon tenancy tests, 12 retrieval eval checks), and live deployed edge checks all passed after the final edit; `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
  - **Security and Tenant Isolation: 9.8/10** — Zero tenant data in `ui://` HTML shells, strict empty CSP, `.strict()` Zod schemas rejecting `orgId`/`userId` across all tools including `open_order_form`, Better Auth + live D1 membership re-checks on every `callServerTool` callback, and `forTenant` Forced RLS across shared and enterprise Neon databases.
  - **Clarity: 9.6/10** — Clean separation across `widgets/shared/`, the three single-purpose widget entry points, `scripts/build-widgets.ts`, `src/sales.ts`, and `src/index.ts`, with strict TypeScript, zero `any`, and zero inline comments.

## What This Step Taught Me

- Bundling React widgets with Vite and `vite-plugin-singlefile` eliminates iframe CSP failures caused by transitive external module fetches, keeping every `ui://` bundle self-contained and portable across Claude and ChatGPT.
- Registering `app.ontoolresult`, `app.ontoolinput`, and `app.onhostcontextchanged` inside `useApp`'s `onAppCreated` callback before `connect()` prevents race conditions where the host delivers the initial tool payload right after the handshake.
- Pairing fixed `@modelcontextprotocol/ext-apps` widgets with strict `.strict()` server tools and `forTenant` Forced RLS keeps interactive UI callbacks (`get_order`, `list_orders`, `get_sales_summary`, `create_order`) just as tenant-isolated as text-only MCP tools.

## Reflection

- **What I learned:** Single-file React bundles served as `ui://` resources with `@modelcontextprotocol/ext-apps` let widgets stay portable across MCP hosts while every interactive `callServerTool` button remains governed by server-side OAuth and Forced RLS.
- **What was hard and how I got past it:** Preventing label collisions on wide currency strings in `SalesChartApp.tsx` and avoiding missed initial tool payloads required registering `ontoolresult` inside `onAppCreated` before `connect()` and tightening SVG column widths.
- **What I will learn next on my own:** Testing MCP Apps host theme tokens and accessible keyboard interactions across both Claude Desktop and ChatGPT iframes.
