// Code generated from crates/tylix-http/src/maintenance_text.rs, the fixed
// text of renderMaintenancePage and MAINTENANCE_LIVE_SCRIPT in
// packages/core/src/http/maintenance.js. DO NOT EDIT. contract/http compares
// the Node, Rust and Go pages byte for byte.

package tylix

const maintenancePageStart = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Down for maintenance</title>
<style>
  * { box-sizing: border-box; }
  :root { --bg:#f3f2f6; --card:#ffffff; --border:#dedbe6; --text:#17151c; --muted:#6b6878; --brand:#0034ca; --tone:#b06c08; --tone-soft:rgba(176,108,8,.12); --error:#cd3c3c; color-scheme: light dark; }
  @media (prefers-color-scheme: dark) { :root { --bg:#17161c; --card:#211f27; --border:#34313d; --text:#ecebf1; --muted:#9592a3; --brand:#3563ff; --tone:#ffc46b; --tone-soft:rgba(255,196,107,.12); --error:#ff7b7b; } }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; background:var(--bg); color:var(--text); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Inter, sans-serif; -webkit-font-smoothing:antialiased; }
  .card { width:100%; max-width:440px; text-align:center; padding:36px 32px 32px; background:var(--card); border:1px solid var(--border); border-radius:20px; box-shadow:0 12px 32px -16px rgba(0,0,0,.25); }
  .icon { width:60px; height:60px; margin:0 auto 18px; border-radius:50%; display:grid; place-items:center; color:var(--tone); background:var(--tone-soft); }
  .code { font-size:12px; font-weight:700; letter-spacing:.1em; color:var(--tone); margin:0 0 6px; }
  h1 { margin:0 0 8px; font-size:22px; letter-spacing:-.01em; }
  p.msg { margin:0; color:var(--muted); font-size:14px; line-height:1.6; }
  form { margin:24px 0 0; padding:20px 0 0; border-top:1px solid var(--border); text-align:left; }
  label { display:block; margin:0 0 8px; font-size:13px; font-weight:600; }
  .row { display:flex; gap:8px; }
  input[type=password] { flex:1; min-width:0; padding:9px 12px; font:inherit; font-size:14px; color:var(--text); background:var(--bg); border:1px solid var(--border); border-radius:9px; }
  input[type=password]:focus { outline:2px solid var(--brand); outline-offset:1px; }
  button { padding:9px 18px; font:inherit; font-size:14px; font-weight:600; color:#fff; background:var(--brand); border:0; border-radius:9px; cursor:pointer; }
  .error { margin:10px 0 0; font-size:13px; color:var(--error); }
  .live { margin:14px 0 0; font-size:12px; color:var(--muted); }
</style>
</head>
<body>
  <main class="card">
    <div class="icon"><svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z"/></svg></div>
    <p class="code">503</p>
    <h1>Down for maintenance</h1>
    <p class="msg">`

const maintenanceLiveScript = `(function(){var s=document.currentScript,next=(s&&s.getAttribute("data-next"))||"/",live=document.getElementById("live");if(live)live.hidden=false;function later(){setTimeout(check,5000)}function check(){fetch(next,{method:"HEAD",cache:"no-store",credentials:"same-origin"}).then(function(r){if(r.status!==503)location.replace(next);else later()},later)}later()})();`
