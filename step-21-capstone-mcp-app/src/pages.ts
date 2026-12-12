export interface ConsentCompanyOption {
  orgId: string;
  name: string;
  role: string;
}

export interface ConsentPageProps {
  clientId: string;
  scopes: string[];
  companyName: string;
  companyRole: string;
  activeOrgId: string;
  companies: ConsentCompanyOption[];
  userEmail: string;
}

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const BASE_STYLES = [
  "*{box-sizing:border-box}",
  "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f8fafc;color:#0f172a;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5}",
  ".card{width:100%;max-width:460px;background:#ffffff;border:1px solid #cbd5e1;border-radius:12px;padding:28px;box-shadow:0 8px 24px rgba(15,23,42,0.08)}",
  "h1{margin:0 0 6px;font-size:22px;font-weight:700;color:#0f172a}",
  ".subtitle{margin:0 0 20px;font-size:14px;color:#334155}",
  ".tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:20px}",
  ".tab{padding:10px;border:1px solid #94a3b8;border-radius:8px;background:#ffffff;color:#0f172a;font-weight:600;font-size:14px;cursor:pointer}",
  ".tab.active{background:#0f172a;color:#ffffff;border-color:#0f172a}",
  ".field{margin-bottom:14px}",
  "label{display:block;margin-bottom:6px;font-size:13px;font-weight:600;color:#0f172a}",
  "input,select{width:100%;padding:10px 12px;border:1px solid #64748b;border-radius:8px;font-size:14px;color:#0f172a;background:#ffffff}",
  "input:focus,select:focus{outline:2px solid #0f172a;outline-offset:1px}",
  ".btn{width:100%;padding:11px 16px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid #0f172a}",
  ".btn-primary{background:#0f172a;color:#ffffff}",
  ".btn-secondary{background:#ffffff;color:#0f172a}",
  ".btn:disabled{opacity:0.6;cursor:not-allowed}",
  ".actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:20px}",
  ".status{margin-top:14px;padding:10px 12px;border-radius:8px;font-size:13px;display:none}",
  ".status.error{display:block;background:#fef2f2;color:#991b1b;border:1px solid #fecaca}",
  ".status.ok{display:block;background:#f0fdf4;color:#166534;border:1px solid #bbf7d0}",
  ".meta{margin:0 0 16px;padding:12px 14px;background:#f1f5f9;border:1px solid #cbd5e1;border-radius:8px;font-size:13px}",
  ".meta-row{display:flex;justify-content:space-between;gap:12px;padding:4px 0}",
  ".meta-label{color:#334155;font-weight:600}",
  ".meta-value{color:#0f172a;word-break:break-all;text-align:right}",
  ".scopes{margin:12px 0 0;padding-left:18px;font-size:13px;color:#0f172a}",
  ".hidden{display:none}",
].join("");

const OAUTH_QUERY_HELPER = [
  "function getSignedOAuthQuery(){",
  "var p=new URLSearchParams(window.location.search);",
  "if(!p.has('sig')){return null;}",
  "var names=p.getAll('ba_param');",
  "if(!names.length){return null;}",
  "var allowed=new Set(names);",
  "var out=new URLSearchParams();",
  "p.forEach(function(v,k){if(k==='sig'||k==='ba_param'||allowed.has(k)){out.append(k,v);}});",
  "return out.toString();",
  "}",
].join("");

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: SECURITY_HEADERS,
  });
}

export function renderAuthErrorPage(title: string, message: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${BASE_STYLES}</style>`,
    "</head>",
    "<body>",
    '<main class="card">',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="subtitle">${escapeHtml(message)}</p>`,
    '<div class="status error">Please restart the connection from your MCP client.</div>',
    "</main>",
    "</body>",
    "</html>",
  ].join("");
}

export function renderLoginPage(): string {
  const script = [
    OAUTH_QUERY_HELPER,
    "var mode='signin';",
    "var tabSignIn=document.getElementById('tab-signin');",
    "var tabSignUp=document.getElementById('tab-signup');",
    "var nameGroup=document.getElementById('name-group');",
    "var nameInput=document.getElementById('name');",
    "var emailInput=document.getElementById('email');",
    "var passwordInput=document.getElementById('password');",
    "var submitBtn=document.getElementById('submit-btn');",
    "var statusBox=document.getElementById('status');",
    "function setStatus(kind,msg){statusBox.className='status '+kind;statusBox.textContent=msg;}",
    "function setMode(next){",
    "mode=next;",
    "var isSignUp=mode==='signup';",
    "tabSignIn.className=isSignUp?'tab':'tab active';",
    "tabSignUp.className=isSignUp?'tab active':'tab';",
    "nameGroup.className=isSignUp?'field':'field hidden';",
    "nameInput.required=isSignUp;",
    "submitBtn.textContent=isSignUp?'Create account and continue':'Sign in and continue';",
    "statusBox.className='status';statusBox.textContent='';",
    "}",
    "tabSignIn.addEventListener('click',function(){setMode('signin');});",
    "tabSignUp.addEventListener('click',function(){setMode('signup');});",
    "document.getElementById('auth-form').addEventListener('submit',async function(ev){",
    "ev.preventDefault();",
    "submitBtn.disabled=true;",
    "statusBox.className='status';statusBox.textContent='';",
    "try{",
    "var oauthQuery=getSignedOAuthQuery();",
    "var payload={email:emailInput.value.trim(),password:passwordInput.value};",
    "if(mode==='signup'){payload.name=nameInput.value.trim();}",
    "if(oauthQuery){payload.oauth_query=oauthQuery;}",
    "var endpoint=mode==='signup'?'/api/auth/sign-up/email':'/api/auth/sign-in/email';",
    "var res=await fetch(endpoint,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(payload)});",
    "var data=await res.json().catch(function(){return {};});",
    "if(!res.ok){setStatus('error',data.message||data.error_description||data.error||'Authentication failed.');submitBtn.disabled=false;return;}",
    "if(data&&typeof data.url==='string'&&data.url.length>0){window.location.assign(data.url);return;}",
    "setStatus('ok','Signed in successfully. You may now connect from your MCP client.');",
    "submitBtn.disabled=false;",
    "}catch(err){",
    "setStatus('error','Network error while contacting the authorization server.');",
    "submitBtn.disabled=false;",
    "}",
    "});",
  ].join("");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>Stockroom MCP Sign In</title>",
    `<style>${BASE_STYLES}</style>`,
    "</head>",
    "<body>",
    '<main class="card">',
    "<h1>Stockroom Sales Assistant</h1>",
    '<p class="subtitle">Sign in or create an account to authorize your MCP client.</p>',
    '<div class="tabs" role="tablist">',
    '<button id="tab-signin" class="tab active" type="button">Sign in</button>',
    '<button id="tab-signup" class="tab" type="button">Create account</button>',
    "</div>",
    '<form id="auth-form">',
    '<div id="name-group" class="field hidden">',
    '<label for="name">Full name</label>',
    '<input id="name" name="name" type="text" autocomplete="name" placeholder="Amina Khan">',
    "</div>",
    '<div class="field">',
    '<label for="email">Work email</label>',
    '<input id="email" name="email" type="email" required autocomplete="email" placeholder="amina@company.com">',
    "</div>",
    '<div class="field">',
    '<label for="password">Password</label>',
    '<input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" placeholder="At least 8 characters">',
    "</div>",
    '<button id="submit-btn" class="btn btn-primary" type="submit">Sign in and continue</button>',
    '<div id="status" class="status" role="alert"></div>',
    "</form>",
    "</main>",
    `<script>${script}</script>`,
    "</body>",
    "</html>",
  ].join("");
}

export function renderConsentPage(props: ConsentPageProps): string {
  const scopeItems = props.scopes.length
    ? props.scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")
    : "<li>Standard MCP access</li>";

  const showPicker = props.companies.length > 1;
  const companySelectHtml = showPicker
    ? [
        '<div class="field">',
        '<label for="company-select">Select company for this connection</label>',
        '<select id="company-select">',
        ...props.companies.map(
          (company) =>
            `<option value="${escapeHtml(company.orgId)}"${company.orgId === props.activeOrgId ? " selected" : ""}>${escapeHtml(company.name)} (${escapeHtml(company.role)})</option>`,
        ),
        "</select>",
        "</div>",
      ].join("")
    : "";

  const script = [
    OAUTH_QUERY_HELPER,
    "var approveBtn=document.getElementById('approve-btn');",
    "var denyBtn=document.getElementById('deny-btn');",
    "var statusBox=document.getElementById('status');",
    "var companySelect=document.getElementById('company-select');",
    "function setStatus(kind,msg){statusBox.className='status '+kind;statusBox.textContent=msg;}",
    "if(companySelect){",
    "companySelect.addEventListener('change',async function(){",
    "approveBtn.disabled=true;denyBtn.disabled=true;",
    "try{",
    "var res=await fetch('/api/company/select',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({orgId:companySelect.value})});",
    "if(!res.ok){var d=await res.json().catch(function(){return {};});setStatus('error',d.error||'Failed to select company.');approveBtn.disabled=false;denyBtn.disabled=false;return;}",
    "window.location.reload();",
    "}catch(err){setStatus('error','Network error selecting company.');approveBtn.disabled=false;denyBtn.disabled=false;}",
    "});",
    "}",
    "async function submitDecision(accept){",
    "approveBtn.disabled=true;denyBtn.disabled=true;",
    "statusBox.className='status';statusBox.textContent='';",
    "try{",
    "var oauthQuery=getSignedOAuthQuery();",
    "if(!oauthQuery){setStatus('error','Missing signed authorization parameters. Restart authorization from your MCP client.');approveBtn.disabled=false;denyBtn.disabled=false;return;}",
    "var res=await fetch('/api/auth/oauth2/consent',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({accept:accept,oauth_query:oauthQuery})});",
    "var data=await res.json().catch(function(){return {};});",
    "if(!res.ok){setStatus('error',data.error_description||data.message||data.error||'Consent submission failed.');approveBtn.disabled=false;denyBtn.disabled=false;return;}",
    "if(data&&typeof data.url==='string'&&data.url.length>0){window.location.assign(data.url);return;}",
    "setStatus('error','Authorization server did not return a redirect URL.');",
    "approveBtn.disabled=false;denyBtn.disabled=false;",
    "}catch(err){",
    "setStatus('error','Network error while submitting consent.');",
    "approveBtn.disabled=false;denyBtn.disabled=false;",
    "}",
    "}",
    "approveBtn.addEventListener('click',function(){submitDecision(true);});",
    "denyBtn.addEventListener('click',function(){submitDecision(false);});",
  ].join("");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>Authorize MCP Access</title>",
    `<style>${BASE_STYLES}</style>`,
    "</head>",
    "<body>",
    '<main class="card">',
    "<h1>Authorize MCP Client</h1>",
    '<p class="subtitle">Review the account, company, and permissions before approving access.</p>',
    companySelectHtml,
    '<div class="meta">',
    `<div class="meta-row"><span class="meta-label">Account</span><span class="meta-value">${escapeHtml(props.userEmail)}</span></div>`,
    `<div class="meta-row"><span class="meta-label">Company</span><span class="meta-value">${escapeHtml(props.companyName)}</span></div>`,
    `<div class="meta-row"><span class="meta-label">Role</span><span class="meta-value">${escapeHtml(props.companyRole)}</span></div>`,
    `<div class="meta-row"><span class="meta-label">Client</span><span class="meta-value">${escapeHtml(props.clientId)}</span></div>`,
    "</div>",
    "<div><strong>Requested permissions</strong>",
    `<ul class="scopes">${scopeItems}</ul>`,
    "</div>",
    '<div class="actions">',
    '<button id="deny-btn" class="btn btn-secondary" type="button">Deny</button>',
    '<button id="approve-btn" class="btn btn-primary" type="button">Approve</button>',
    "</div>",
    '<div id="status" class="status" role="alert"></div>',
    "</main>",
    `<script>${script}</script>`,
    "</body>",
    "</html>",
  ].join("");
}
