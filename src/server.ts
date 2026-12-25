import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { JsonObject } from "./core/canonical.js";
import type { ButlerConfig } from "./config.js";
import { BrowserSpaceInUseError, ButlerService, InvalidBrowserSpaceError, parseBrowserSpace, type TaskRecord } from "./runtime/service.js";
import { detectLocalServers } from "./runtime/localProviders.js";
import { powerSourcesView, ProviderHealthError, presetById } from "./providers/catalog.js";
import { publicToolSpecs } from "./tools/registry.js";
import { isProviderReady, NoModelError, NoProviderError } from "./providers/index.js";
import { providerHttpFailure, providerNetworkFailure } from "./providers/types.js";

const VERSION = "0.4.1";
const BODY_LIMIT = 1024 * 1024;

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, hint?: string): void {
  sendJson(res, status, { error: { code, message, ...(hint ? { hint } : {}) } });
}

function sendText(res: ServerResponse, status: number, body: string, contentType: string): void {
  res.writeHead(status, { "content-type": contentType, "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > BODY_LIMIT) {
        reject(new BadRequestError("request body is too large", "Keep the request body under 1 MiB."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const body = await readBody(req);
  if (!body.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new BadRequestError("request body must be valid JSON", "Send a JSON object as the request body.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BadRequestError("JSON body must be an object", "Send a JSON object, not an array or a single value.");
  return parsed as JsonObject;
}

function dashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Butler · Setup</title>
<style>
:root{--night:#05070a;--glass:#0c0d11;--cyan:#7aebff;--muted:#a4afb9;--rim:#ffffff26;--emerald:#34D399;--amber:#FBBF24;--rose:#FB7185;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;background:var(--night);color:#fff;-webkit-font-smoothing:antialiased}
header{display:flex;align-items:center;gap:12px;padding:20px 28px;border-bottom:1px solid var(--rim)}
header svg{width:34px;height:17px;color:#fff}header h1{font-size:20px;font-weight:600;letter-spacing:-.5px;margin:0}
.pill{margin-left:auto;border:1px solid var(--rim);border-radius:99px;padding:3px 12px;font-size:12px;color:var(--muted)}
.pill .dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--emerald);box-shadow:0 0 10px #7aebffaf;margin-right:6px}
main{max-width:1080px;margin:0 auto;padding:28px;display:grid;grid-template-columns:1fr 1fr;gap:20px;align-items:start}
.card{background:var(--glass);border:1px solid var(--rim);border-radius:12px;padding:18px}
.card h2{font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--cyan);margin:0 0 12px}
.full{grid-column:1/-1}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:break-word;color:var(--muted)}
button{border:1px solid var(--rim);border-radius:99px;background:#ffffff08;color:#fff;padding:7px 14px;font-weight:550;cursor:pointer;font-size:13px}
button:hover{color:var(--cyan);border-color:currentColor}
button.primary{background:var(--cyan);color:var(--night);border-color:var(--cyan)}
input,select{background:#0f1115;color:#e8eaf0;border:1px solid #384153;border-radius:9px;padding:8px;font-size:13px;width:100%}
label{display:block;font-size:12px;color:var(--muted);margin:10px 0 4px}
.row{display:flex;gap:10px;align-items:center}.grow{flex:1}
.server{border-top:1px solid var(--rim);padding:10px 0;display:flex;gap:12px;align-items:center}.server .grow{min-width:0}.server .mono{min-height:16px}
.badge{border:1px solid var(--rim);border-radius:99px;padding:1px 8px;font-size:11px;color:var(--muted);white-space:nowrap}
.badge.current{color:var(--cyan);border-color:var(--cyan)}
.server.active{border-left:2px solid var(--cyan);padding-left:10px}
.models{font-size:12px;color:var(--muted)}
.k-ok{font-size:12px;color:var(--emerald)}.k-warn{font-size:12px;color:var(--amber)}.k-local{font-size:12px;color:var(--muted)}
.status.error{color:var(--rose)}
.ctl{display:flex;gap:8px;align-items:center}.ctl input{width:180px}
button:disabled{opacity:.45;cursor:not-allowed}button:disabled:hover{color:#fff;border-color:var(--rim)}
.tier{font-weight:700;font-size:12px}.T0,.T1{color:var(--emerald)}.T2{color:var(--amber)}.T3{color:var(--rose)}
table{width:100%;border-collapse:collapse;font-size:13px}td{padding:7px 6px;border-bottom:1px solid var(--rim);vertical-align:top}
.status{font-size:12px;color:var(--muted);min-height:16px;margin-top:8px}
.tool{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid var(--rim);font-size:13px}.tool span:last-child{color:var(--muted);font-size:12px}
footer{max-width:1080px;margin:0 auto;padding:0 28px 28px;color:var(--muted);font-size:13px}
kbd{display:inline-grid;place-items:center;color:#c4ccd1;font:13px -apple-system,BlinkMacSystemFont,sans-serif;background:#ffffff08;border:1px solid #ffffff2e;border-radius:7px;padding:3px 7px 5px;box-shadow:0 2px #fff2}
@media (max-width:820px){main{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
<svg viewBox="59 95 138 66" aria-hidden="true"><path d="M68 97 108 117Q112 119 112 123V133Q112 137 108 139L68 159Q60 159 60 151V105Q60 97 68 97ZM188 97 148 117Q144 119 144 123V133Q144 137 148 139L188 159Q196 159 196 151V105Q196 97 188 97Z" fill="currentColor"/><rect x="120" y="116" width="16" height="24" rx="5.5" fill="var(--cyan)"/></svg>
<h1>Butler</h1>
<span class="pill" id="health">checking</span>
</header>
<main>
<section class="card full">
<h2>Power source</h2>
<p class="mono">Cloud presets run on your own API keys — Butler only reads the key's environment variable name, never the key. Local servers you already run appear below.</p>
<div id="powerSources" role="list">loading…</div>
<div class="status" id="powerStatus" role="status" aria-live="polite"></div>
</section>
<section class="card">
<h2>Model</h2>
<div class="mono" id="providerLine">loading…</div>
<div class="status" id="providerStatus"></div>
<button onclick="detect()">Detect local servers</button>
<div id="servers"></div>
<label>Base URL (loopback)</label><input id="providerBase" placeholder="http://127.0.0.1:8080/v1">
<label>Model</label><input id="providerModel" placeholder="model id or local path">
<label>API key env name (optional)</label><input id="providerKey" placeholder="NATIV_API_KEY">
<div class="status" id="manualStatus"></div>
<button class="primary" onclick="applyManual()">Attach</button>
</section>
<section class="card">
<h2>Authority</h2>
<div class="row"><input type="checkbox" id="autoT2" style="width:auto" onchange="setAutoT2(this.checked)"><label for="autoT2" style="margin:0">Auto-approve T2 actions</label></div>
<p class="mono">Everyday actions run without asking; everything stays logged in the transcript and Esc takes over.</p>
<table id="grants"></table>
<label>Grant a tool a tier</label>
<div class="row"><select id="grantTool" class="grow"></select><select id="grantTier" style="width:80px"><option>T1</option><option>T2</option><option>T3</option></select><button onclick="addGrant()">Grant</button></div>
<div class="status" id="grantStatus"></div>
</section>
<section class="card full">
<h2>Tools</h2>
<div id="tools">loading…</div>
</section>
</main>
<footer>Setup only. To use Butler, press <strong>Fn + Command</strong> and talk. Stop anytime: <kbd>Esc</kbd> or say stop.</footer>
<script>
const fragment=new URLSearchParams(location.hash.replace(/^#/,''));
const token=fragment.get('token')||sessionStorage.getItem('butler-token')||'';
if(token)sessionStorage.setItem('butler-token',token);
function authHeaders(){return {'authorization':'Bearer '+token,'content-type':'application/json'}}
function el(tag,cls,text){const x=document.createElement(tag);if(cls)x.className=cls;if(text!==undefined)x.textContent=text;return x}
async function api(path,opts){const r=await fetch(path,{...opts,headers:authHeaders()});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error&&[j.error.message,j.error.hint].filter(Boolean).join(' ')||r.statusText);return j}
async function loadHealth(){try{const r=await fetch('/health');const j=await r.json();document.getElementById('health').textContent='v'+j.version}catch(e){document.getElementById('health').textContent='offline'}}
async function loadProvider(){try{const j=await api('/v1/provider');const p=j.provider;document.getElementById('providerLine').textContent=p.baseUrl?(p.baseUrl+' · '+(p.model||'no model picked yet')+(p.apiKeyEnv?' · key: '+p.apiKeyEnv:' · no key')):'No provider selected — pick a power source below, then choose a model.'}catch(e){document.getElementById('providerLine').textContent=e.message}}
async function loadPowerSources(){
 const root=document.getElementById('powerSources');
 try{const j=await api('/v1/power-sources');const cur=j.current||{};root.innerHTML='';
  for(const s of j.sources){
   const active=s.baseUrl===cur.baseUrl;
   const row=el('div','server'+(active?' active':''));row.setAttribute('role','listitem');
   const g=el('div','grow');
   const head=el('div','row');head.appendChild(el('strong','',s.label));head.appendChild(el('span','badge',s.type));
   if(active)head.appendChild(el('span','badge current','current'));
   g.appendChild(head);
   g.appendChild(el('div','mono',s.baseUrl));
   g.appendChild(el('div','models',s.sampleModels.length?'e.g. '+s.sampleModels.join(', '):'bring your own model id'));
   const env=s.apiKeyEnv||'';
   g.appendChild(el('div',s.local?'k-local':(s.keyFound?'k-ok':'k-warn'),s.local?'local — no key':(s.keyFound?'key ready':'needs '+env)));
   const model=el('input');model.type='text';model.placeholder='model id';
   model.value=active&&cur.model?cur.model:(s.sampleModels[0]||'');
   model.setAttribute('aria-label',s.label+' model');
   const b=el('button','','Switch');
   b.setAttribute('aria-label','Switch power source to '+s.label);
   if(!s.keyFound&&!s.local){b.disabled=true;b.title='Set '+env+' in the Butler daemon environment, then restart it'}
   b.onclick=()=>switchPower(s,model.value.trim());
   const ctl=el('div','ctl');ctl.appendChild(model);ctl.appendChild(b);
   row.appendChild(g);row.appendChild(ctl);root.appendChild(row)}}
 catch(e){root.textContent=e.message}
}
async function switchPower(s,model){
 const st=document.getElementById('powerStatus');st.className='status';st.textContent='probing '+s.label+'…';
 try{
  await api('/v1/provider',{method:'POST',body:JSON.stringify(model?{presetId:s.id,model}:{presetId:s.id})});
  st.textContent='switched to '+s.label+(model?' · '+model:'');loadProvider();loadPowerSources()}
 catch(e){st.className='status error';st.textContent=e.message}
}
async function detect(){
 const s=document.getElementById('providerStatus');s.textContent='scanning loopback…';
 try{const j=await api('/v1/local-providers');const root=document.getElementById('servers');root.innerHTML='';s.textContent=j.servers.length?j.servers.length+' local server(s) found':'No local servers detected';
  for(const sv of j.servers){const row=el('div','server');const g=el('div','grow');g.appendChild(el('div','',sv.name));g.appendChild(el('div','mono',sv.baseUrl+' · '+sv.models.length+' model(s)'));
   const b=el('button','','Attach');b.onclick=async()=>{try{await api('/v1/provider',{method:'POST',body:JSON.stringify({baseUrl:sv.baseUrl,...(sv.models[0]?{model:sv.models[0]}:{})})});s.textContent='attached '+sv.name;loadProvider()}catch(err){s.textContent=err.message}};
   row.appendChild(g);row.appendChild(b);root.appendChild(row)}}catch(e){s.textContent=e.message}
}
async function applyManual(){
 const st=document.getElementById('manualStatus');st.textContent='';
 try{const body={baseUrl:document.getElementById('providerBase').value.trim()};
  const m=document.getElementById('providerModel').value.trim();if(m)body.model=m;
  const k=document.getElementById('providerKey').value.trim();if(k)body.apiKeyEnv=k;
  await api('/v1/provider',{method:'POST',body:JSON.stringify(body)});st.textContent='attached';loadProvider()}catch(e){st.textContent=e.message}
}
async function loadAuthority(){
 try{const j=await api('/v1/authority');const a=j.authority;document.getElementById('autoT2').checked=!!a.autoT2;
  const t=document.getElementById('grants');t.innerHTML='';
  for(const g of a.grants||[]){const tr=document.createElement('tr');
   tr.appendChild(el('td','tier '+g.tier,g.tier));tr.appendChild(el('td','mono',g.tool));
   const td=document.createElement('td');const b=el('button','','Revoke');b.onclick=async()=>{await api('/v1/grants/'+g.id,{method:'DELETE'});loadAuthority()};td.appendChild(b);tr.appendChild(td);t.appendChild(tr)}}catch(e){document.getElementById('grantStatus').textContent=e.message}
}
async function setAutoT2(v){try{await api('/v1/authority',{method:'POST',body:JSON.stringify({autoT2:v})});loadAuthority()}catch(e){alert(e.message)}}
async function addGrant(){
 const st=document.getElementById('grantStatus');
 try{await api('/v1/grants',{method:'POST',body:JSON.stringify({tool:document.getElementById('grantTool').value,tier:document.getElementById('grantTier').value})});st.textContent='granted';loadAuthority()}catch(e){st.textContent=e.message}
}
async function loadTools(){
 try{const j=await api('/v1/tools');const root=document.getElementById('tools');root.innerHTML='';const sel=document.getElementById('grantTool');sel.innerHTML='';
  for(const t of j.tools){const row=el('div','tool');row.appendChild(el('span','tier '+t.tier,t.tier));row.appendChild(el('span','',t.name));row.appendChild(el('span','',t.description));root.appendChild(row);
   const o=document.createElement('option');o.value=t.name;o.textContent=t.name;sel.appendChild(o)}}catch(e){document.getElementById('tools').textContent=e.message}
}
loadHealth();loadProvider();loadPowerSources();loadAuthority();loadTools();
</script>
</body>
</html>`;
}

function authenticated(req: IncomingMessage, token: string): boolean {
  // An empty or whitespace-only token would let "Bearer " authenticate; fail closed instead (audit V3).
  if (token.trim() === "") return false;
  const header = req.headers.authorization ?? "";
  // Compare raw latin1 bytes: header strings arrive latin1-decoded, and UTF-8 re-encoding would give
  // bytes >= 0x80 a different length, making timingSafeEqual throw a RangeError (audit V11).
  const actual = Buffer.from(header, "latin1");
  const expected = Buffer.from(`Bearer ${token}`, "latin1");
  if (actual.length !== expected.length) return false;
  try {
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function resolveToken(explicit?: string): string {
  const candidate = explicit ?? process.env.BUTLER_TOKEN;
  return typeof candidate === "string" && candidate.trim() !== "" ? candidate : randomUUID();
}

class BadRequestError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
  }
}

export interface ButlerServerHandle {
  server: Server;
  service: ButlerService;
  token: string;
  port: number;
  close(): Promise<void>;
}

export async function startButlerServer(config: ButlerConfig, options: { token?: string } = {}): Promise<ButlerServerHandle> {
  if ((config.server.host !== "127.0.0.1" && config.server.host !== "localhost" && config.server.host !== "::1") && process.env.BUTLER_ALLOW_REMOTE !== "1") {
    throw new Error("refusing to bind Butler outside loopback without BUTLER_ALLOW_REMOTE=1");
  }
  const service = new ButlerService(config);
  const token = resolveToken(options.token);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true, version: VERSION, providerConfigured: isProviderReady(service.config.provider) });
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        sendText(res, 200, dashboardHtml(), "text/html; charset=utf-8");
        return;
      }
      if (!authenticated(req, token)) {
        sendError(res, 401, "unauthorized", "Missing or invalid Butler token.", "Send the token as 'Authorization: Bearer <token>' (from the Setup URL or BUTLER_TOKEN).");
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/tools") {
        sendJson(res, 200, { tools: publicToolSpecs() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/authority") {
        sendJson(res, 200, { authority: service.authority.snapshot() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/provider") {
        sendJson(res, 200, { provider: service.providerSnapshot() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/power-sources") {
        sendJson(res, 200, { sources: powerSourcesView(), current: service.providerSnapshot() });
        return;
      }
      // /v1/provider/attach is the alias the setup UI posts preset attaches to.
      if (req.method === "POST" && (url.pathname === "/v1/provider" || url.pathname === "/v1/provider/attach")) {
        const body = await readJson(req);
        if ("apiKey" in body) {
          sendError(res, 400, "invalid_request", "Butler never accepts raw API keys.", "Store the key in an environment variable and send its name as apiKeyEnv.");
          return;
        }
        for (const key of Object.keys(body)) {
          if (key !== "baseUrl" && key !== "model" && key !== "apiKeyEnv" && key !== "presetId") {
            sendError(res, 400, "invalid_request", `Unknown field "${key}" in the provider request.`, "Send only baseUrl or presetId, plus optional model and apiKeyEnv.");
            return;
          }
        }
        const presetId = typeof body.presetId === "string" && body.presetId !== "" ? body.presetId : undefined;
        if (body.presetId !== undefined && typeof body.presetId !== "string") {
          sendError(res, 400, "invalid_request", "presetId must be a string.", "Send a preset id as a string, e.g. \"openai\".");
          return;
        }
        if (presetId !== undefined) {
          // A catalog preset carries its own endpoint and key variable; caller overrides are rejected.
          if ("baseUrl" in body) {
            sendError(res, 400, "invalid_request", "presetId and baseUrl cannot be combined.", "Send presetId alone (it carries its own endpoint), or baseUrl for a custom server.");
            return;
          }
          if ("apiKeyEnv" in body) {
            sendError(res, 400, "invalid_request", "A preset carries its own API key variable.", "Remove apiKeyEnv; set the preset's key variable in the daemon environment instead.");
            return;
          }
        }
        if (presetId === undefined && typeof body.baseUrl !== "string") {
          sendError(res, 400, "invalid_request", "baseUrl must be a string.", "Send an http(s) URL as a string, e.g. \"http://127.0.0.1:11434/v1\".");
          return;
        }
        if (body.model !== undefined && typeof body.model !== "string") {
          sendError(res, 400, "invalid_request", "model must be a string.", "Send the model id as a string, e.g. \"gpt-4o\".");
          return;
        }
        if (body.apiKeyEnv !== undefined && typeof body.apiKeyEnv !== "string") {
          sendError(res, 400, "invalid_request", "apiKeyEnv must be a string.", "Send the environment variable name as a string, e.g. \"OPENAI_API_KEY\".");
          return;
        }
        // Observe the probe's HTTP status so a failed attach says WHY (auth, endpoint,
        // outage) instead of collapsing every failure into provider_unreachable.
        let probeStatus: number | undefined;
        const probeFetch: typeof fetch = async (input, init) => {
          const response = await fetch(input, init);
          probeStatus = response.status;
          return response;
        };
        try {
          const provider = await service.attachProvider(
            presetId !== undefined
              ? { presetId, ...(typeof body.model === "string" ? { model: body.model } : {}) }
              : {
                  baseUrl: body.baseUrl as string,
                  ...(typeof body.model === "string" ? { model: body.model } : {}),
                  ...(typeof body.apiKeyEnv === "string" ? { apiKeyEnv: body.apiKeyEnv } : {}),
                },
            probeFetch,
          );
          sendJson(res, 200, { provider });
        } catch (error) {
          if (error instanceof ProviderHealthError) {
            const preset = presetId !== undefined ? presetById(presetId) : undefined;
            const failure = probeStatus === undefined
              ? providerNetworkFailure(error)
              : providerHttpFailure(probeStatus, preset?.type ?? "openai-compatible", preset?.apiKeyEnv);
            sendError(res, failure.status, failure.code, failure.message, failure.hint);
            return;
          }
          if (error instanceof TypeError) {
            const missingKey = /^missing key: (\S+)$/.exec(error.message);
            if (missingKey) {
              sendError(res, 400, "invalid_request", `The API key variable ${missingKey[1]} is not set.`, `Set ${missingKey[1]} in the Butler daemon environment, then restart Butler.`);
              return;
            }
            const unknownPreset = /^unknown presetId "(.+)"$/.exec(error.message);
            if (unknownPreset) {
              sendError(res, 400, "invalid_request", `Unknown power source "${unknownPreset[1]}".`, "Pick a preset id from GET /v1/power-sources, e.g. \"openai\" or \"ollama\".");
              return;
            }
            sendError(res, 400, "invalid_request", error.message, "Fix the field named in the message and resend the request.");
            return;
          }
          throw error;
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/local-providers") {
        sendJson(res, 200, { servers: await detectLocalServers() });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/authority") {
        const body = await readJson(req);
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== "autoT2" || typeof body.autoT2 !== "boolean") {
          sendError(res, 400, "invalid_request", "The authority request must contain only autoT2.", "Send {\"autoT2\": true} or {\"autoT2\": false}.");
          return;
        }
        sendJson(res, 200, { authority: service.authority.setAutoT2(body.autoT2) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/grants") {
        const body = await readJson(req);
        const keys = Object.keys(body).sort();
        if (keys.length !== 2 || keys[0] !== "tier" || keys[1] !== "tool" || typeof body.tool !== "string" || typeof body.tier !== "string") {
          sendError(res, 400, "invalid_request", "A grant needs exactly a tool and a tier.", "Send {\"tool\": \"<name>\", \"tier\": \"T1\" | \"T2\" | \"T3\"}.");
          return;
        }
        try {
          const result = service.authority.addGrant(body.tool, body.tier);
          sendJson(res, 200, { grant: result.grant, created: result.created, authority: result.snapshot });
        } catch (error) {
          if (error instanceof TypeError) {
            sendError(res, 400, "invalid_request", error.message, "Use a known tool name and a tier of T1, T2, or T3.");
            return;
          }
          throw error;
        }
        return;
      }
      const grantMatch = url.pathname.match(/^\/v1\/grants\/([A-Za-z0-9:._-]{1,200})$/);
      if (grantMatch && req.method === "DELETE") {
        const result = service.authority.revokeGrant(grantMatch[1] as string);
        sendJson(res, 200, { revoked: result.revoked, authority: result.snapshot });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/tools/call") {
        const body = await readJson(req);
        if (typeof body.tool !== "string") {
          sendError(res, 400, "invalid_request", "tool must be a string.", "Send the tool name as a string, e.g. \"fs.read\".");
          return;
        }
        const args = typeof body.args === "object" && body.args !== null && !Array.isArray(body.args) ? (body.args as JsonObject) : {};
        const action = await service.directToolCall(body.tool, args);
        sendJson(res, action.ok ? 200 : 409, { action });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/tasks") {
        const body = await readJson(req);
        if (typeof body.prompt !== "string" || body.prompt.trim().length === 0) {
          sendError(res, 400, "invalid_request", "prompt must be a non-empty string.", "Put the instruction for Butler in the prompt field.");
          return;
        }
        if ("apiKey" in body) {
          sendError(res, 400, "invalid_request", "Butler never accepts raw API keys.", "Store the key in an environment variable and send its name as apiKeyEnv.");
          return;
        }
        const provider = typeof body.provider === "object" && body.provider !== null && !Array.isArray(body.provider) ? (body.provider as Record<string, unknown>) : undefined;
        const providerPatch: Record<string, unknown> = {};
        if (provider) {
          for (const key of ["model", "maxTokens", "temperature"]) {
            if (provider[key] !== undefined) providerPatch[key] = provider[key];
          }
        }
        if (body.maxSteps !== undefined && (typeof body.maxSteps !== "number" || !Number.isFinite(body.maxSteps))) {
          sendError(res, 400, "invalid_request", "maxSteps must be a finite number.", "Send a whole number from 1 to 100.");
          return;
        }
        if (body.auto !== undefined && typeof body.auto !== "boolean") {
          sendError(res, 400, "invalid_request", "auto must be a boolean.", "Send true or false.");
          return;
        }
        if (body.live !== undefined && typeof body.live !== "boolean") {
          sendError(res, 400, "invalid_request", "live must be a boolean.", "Send true or false.");
          return;
        }
        const browserSpace = parseBrowserSpace(body.browserSpace);
        let task: TaskRecord;
        try {
          task = service.startTask({
            prompt: body.prompt,
            provider: providerPatch,
            ...(typeof body.maxSteps === "number" ? { maxSteps: Math.min(Math.max(Math.floor(body.maxSteps), 1), 100) } : {}),
            ...(typeof body.auto === "boolean" ? { auto: body.auto } : {}),
            ...(typeof body.live === "boolean" ? { live: body.live } : {}),
            ...(browserSpace !== undefined ? { browserSpace } : {}),
          });
        } catch (error) {
          if (error instanceof NoProviderError || error instanceof NoModelError) {
            sendError(res, 409, error.code, error.message, error instanceof NoProviderError
              ? "Open Setup, pick a power source, then choose a model."
              : "Open Setup and choose a model for this provider.");
            return;
          }
          throw error;
        }
        sendJson(res, 202, { task });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/tasks") {
        sendJson(res, 200, { tasks: service.listTasks() });
        return;
      }
      const taskMatch = url.pathname.match(/^\/v1\/tasks\/([0-9a-f-]+)(\/stop)?$/);
      if (taskMatch) {
        const id = taskMatch[1] as string;
        if (req.method === "GET" && !taskMatch[2]) {
          const task = service.getTask(id);
          if (!task) sendError(res, 404, "not_found", "Task not found.", "List tasks with GET /v1/tasks to find the right id.");
          else sendJson(res, 200, { task });
          return;
        }
        if (req.method === "POST" && taskMatch[2] === "/stop") {
          sendJson(res, (await service.stopTask(id)) ? 200 : 404, { stopped: true });
          return;
        }
      }
      if (req.method === "GET" && url.pathname === "/v1/approvals") {
        sendJson(res, 200, { approvals: service.broker.list() });
        return;
      }
      const approvalMatch = url.pathname.match(/^\/v1\/approvals\/([0-9a-f]{64})$/);
      if (approvalMatch && req.method === "POST") {
        const body = await readJson(req);
        const digest = approvalMatch[1] as string;
        const approved = body.approve === true;
        // The approval channel is server-assigned, never client-asserted. Echoing the digest
        // prefix is the only proof-of-attention a REST client can supply, so it maps to "key".
        // Everything else is a plain API approval, which the kernel rejects for T3.
        const confirmation = typeof body.confirmation === "string" ? body.confirmation.trim() : "";
        const via = confirmation.length >= 8 && digest.startsWith(confirmation) ? "key" : "api";
        const pendingEntry = service.broker.list().find((entry) => entry.digest === digest);
        if (approved && pendingEntry?.tier === "T3" && via !== "key") {
          sendError(res, 400, "confirmation_required", "This T3 approval needs typed confirmation.", `Resend with confirmation="${digest.slice(0, 8)}" in the request body.`);
          return;
        }
        const ok = approved ? service.broker.approve(digest, via) : service.broker.decline(digest);
        sendJson(res, ok ? 200 : 404, { ok, via });
        return;
      }
      const transcriptMatch = url.pathname.match(/^\/v1\/transcripts\/([0-9a-f-]+)$/);
      if (transcriptMatch && req.method === "GET") {
        const task = service.getTask(transcriptMatch[1] as string);
        if (!task?.transcriptPath) {
          sendError(res, 404, "not_found", "Transcript not found.", "The task has not produced a transcript yet; check its status with GET /v1/tasks/<id>.");
          return;
        }
        sendText(res, 200, readFileSync(task.transcriptPath, "utf8"), "application/x-ndjson; charset=utf-8");
        return;
      }
      sendError(res, 404, "not_found", "Route not found.", "Check the API path, e.g. /v1/tools or /v1/tasks.");
    } catch (error) {
      if (error instanceof BadRequestError) sendError(res, 400, "invalid_request", error.message, error.hint);
      else if (error instanceof InvalidBrowserSpaceError) sendError(res, 400, "invalid_request", error.message, "Use 1-32 lowercase letters, digits, hyphens, or underscores.");
      else if (error instanceof BrowserSpaceInUseError) sendError(res, 409, "browser_space_in_use", error.message, "Stop the task using that space, or choose a different browserSpace.");
      else {
        // stderr is captured verbatim into the app's persisted daemon.log, so stack traces (URLs and absolute paths)
        // and free-text message content must never be written there; the REST body stays the fixed generic one (audit V10).
        const name = error instanceof Error && error.name ? error.name : "Error";
        const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : "";
        const safeMessage = rawMessage
          .replace(/https?:\/\/\S+/g, "[URL]")
          .replace(/\S*(?:\/|[A-Za-z]:\\)\S*/g, "[PATH]")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);
        console.error(`[butler] internal server error: ${name}: ${safeMessage}`);
        sendError(res, 500, "internal_error", "internal error");
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.server.port, config.server.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : config.server.port;
  return {
    server,
    service,
    token,
    port,
    close: async () => {
      await service.close();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
