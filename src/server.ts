import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { JsonObject } from "./core/canonical.js";
import type { ButlerConfig } from "./config.js";
import { BrowserSpaceInUseError, ButlerService, InvalidBrowserSpaceError, parseBrowserSpace } from "./runtime/service.js";
import { publicToolSpecs } from "./tools/registry.js";

const VERSION = "0.1.7";
const BODY_LIMIT = 1024 * 1024;

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value, null, 2);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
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
        reject(new Error("request body is too large"));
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
    throw new BadRequestError("request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BadRequestError("JSON body must be an object");
  return parsed as JsonObject;
}

function dashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Butler</title>
<style>
:root{color-scheme:light dark;font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f1115;color:#e8eaf0}
body{margin:0;padding:24px;max-width:1100px;margin:auto}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin-top:28px}.muted{color:#9aa3b2;font-size:13px}
.card{background:#171b23;border:1px solid #2b3240;border-radius:12px;padding:16px;margin-top:12px}
.row{display:flex;gap:12px;align-items:center;justify-content:space-between}.grow{flex:1}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
button{border:0;border-radius:8px;padding:8px 12px;font-weight:650;cursor:pointer}.approve{background:#75d39a;color:#062013}.decline{background:#f08383;color:#2a0707}.stop{background:#2f394b;color:#e8eaf0}
input,textarea,select{background:#0f1115;color:#e8eaf0;border:1px solid #384153;border-radius:8px;padding:9px;width:100%;box-sizing:border-box}textarea{min-height:80px;margin-top:8px}
label{font-size:13px;color:#aab2c0;display:block;margin:10px 0 5px}.tier{font-weight:700}.T2{color:#f4bf75}.T3{color:#f08383}.status{display:inline-block;border:1px solid #465068;border-radius:999px;padding:2px 8px;font-size:12px}
</style>
</head>
<body>
<h1>Butler</h1>
<div class="muted">Local computer-use coordination. Approvals are bound to the exact action digest.</div>
<div class="card">
  <div class="row"><strong>New task</strong><button class="stop" onclick="refresh()">Refresh</button></div>
  <label>Prompt</label><textarea id="prompt" placeholder="Example: open example.com and read the page title"></textarea>
  <label>Max steps</label><input id="maxSteps" type="number" min="1" max="100" value="8">
  <div class="row" style="margin-top:12px"><span class="muted" id="formStatus"></span><button class="approve" onclick="startTask()">Start task</button></div>
</div>
<h2>Pending approvals</h2><div id="approvals"></div>
<h2>Tasks</h2><div id="tasks"></div>
<script>
const fragment=new URLSearchParams(location.hash.replace(/^#/,''));
const token=fragment.get('token')||sessionStorage.getItem('butler-token')||'';
if(token)sessionStorage.setItem('butler-token',token);
function authHeaders(){return {'authorization':'Bearer '+token,'content-type':'application/json'}}
function el(tag,cls,text){const x=document.createElement(tag);if(cls)x.className=cls;if(text!==undefined)x.textContent=text;return x}
async function api(path,opts){const r=await fetch(path,{...opts,headers:authHeaders()});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error&&j.error.message||r.statusText);return j}
async function startTask(){
 const prompt=document.getElementById('prompt').value;
 const maxSteps=Number(document.getElementById('maxSteps').value)||8;
 const status=document.getElementById('formStatus');status.textContent='starting';
 try{await api('/v1/tasks',{method:'POST',body:JSON.stringify({prompt,maxSteps})});document.getElementById('prompt').value='';status.textContent='started';refresh()}catch(e){status.textContent=e.message}
}
async function decide(digest,approved,confirmation){
 const body=confirmation?{approve:approved,confirmation}:{approve:approved};
 try{await api('/v1/approvals/'+digest,{method:'POST',body:JSON.stringify(body)});refresh()}catch(e){alert(e.message)}
}
async function stopTask(id){
 try{await api('/v1/tasks/'+id+'/stop',{method:'POST',body:'{}'});refresh()}catch(e){alert(e.message)}
}
function renderApprovals(items){
 const root=document.getElementById('approvals');root.innerHTML='';
 if(!items.length){root.appendChild(el('div','muted','No pending approvals'));return}
 for(const a of items){
  const card=el('div','card');
  const row=el('div','row');
  const main=el('div','grow');main.appendChild(el('div','tier '+a.tier,a.tier+' approval'));
  main.appendChild(el('div','',a.readback));main.appendChild(el('div','mono muted',a.digest));
  const buttons=el('div');
  const yes=el('button','approve','Approve');
  if(a.tier==='T3'){
   const wanted=a.digest.slice(0,8);
   const input=el('input');input.placeholder='type '+wanted+' to approve';input.style.marginBottom='8px';input.autocomplete='off';
   yes.onclick=()=>decide(a.digest,true,input.value.trim());
   buttons.appendChild(input);
  }else{
   yes.onclick=()=>decide(a.digest,true);
  }
  const no=el('button','decline','Decline');no.onclick=()=>decide(a.digest,false);
  buttons.appendChild(yes);buttons.appendChild(document.createTextNode(' '));buttons.appendChild(no);
  row.appendChild(main);row.appendChild(buttons);card.appendChild(row);root.appendChild(card);
 }
}
function renderTasks(items){
 const root=document.getElementById('tasks');root.innerHTML='';
 if(!items.length){root.appendChild(el('div','muted','No tasks yet'));return}
 for(const t of items){
  const card=el('div','card');
  const row=el('div','row');
  const main=el('div','grow');main.appendChild(el('span','status',t.status));main.appendChild(document.createTextNode(' '));
  main.appendChild(el('strong','',t.prompt.slice(0,140)));main.appendChild(el('div','mono muted',t.id));
  if(t.finalText)main.appendChild(el('div','muted',t.finalText.slice(0,240)));
  if(t.error)main.appendChild(el('div','muted','error: '+t.error));
  row.appendChild(main);
  if(t.status==='running'||t.status==='queued'){const stop=el('button','stop','Stop');stop.onclick=()=>stopTask(t.id);row.appendChild(stop)}
  card.appendChild(row);root.appendChild(card);
 }
}
async function refresh(){
 try{const [a,t]=await Promise.all([api('/v1/approvals',{}),api('/v1/tasks',{})]);renderApprovals(a.approvals||[]);renderTasks(t.tasks||[])}catch(e){document.getElementById('approvals').innerHTML='';document.getElementById('approvals').appendChild(el('div','muted',e.message))}
}
refresh();setInterval(refresh,2000);
</script>
</body>
</html>`;
}

function authenticated(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const expected = `Bearer ${token}`;
  if (header.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
}

class BadRequestError extends Error {}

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
  const token = options.token ?? process.env.BUTLER_TOKEN ?? randomUUID();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      if (url.pathname === "/health") {
        sendJson(res, 200, { ok: true, version: VERSION });
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        sendText(res, 200, dashboardHtml(), "text/html; charset=utf-8");
        return;
      }
      if (!authenticated(req, token)) {
        sendError(res, 401, "unauthorized", "missing or invalid Butler token");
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
      if (req.method === "POST" && url.pathname === "/v1/authority") {
        const body = await readJson(req);
        const keys = Object.keys(body);
        if (keys.length !== 1 || keys[0] !== "autoT2" || typeof body.autoT2 !== "boolean") {
          sendError(res, 400, "invalid_request", "authority accepts only {autoT2: boolean}");
          return;
        }
        sendJson(res, 200, { authority: service.authority.setAutoT2(body.autoT2) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/grants") {
        const body = await readJson(req);
        const keys = Object.keys(body).sort();
        if (keys.length !== 2 || keys[0] !== "tier" || keys[1] !== "tool" || typeof body.tool !== "string" || typeof body.tier !== "string") {
          sendError(res, 400, "invalid_request", "grant accepts only {tool, tier}");
          return;
        }
        try {
          const result = service.authority.addGrant(body.tool, body.tier);
          sendJson(res, 200, { grant: result.grant, created: result.created, authority: result.snapshot });
        } catch (error) {
          if (error instanceof TypeError) {
            sendError(res, 400, "invalid_request", error.message);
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
          sendError(res, 400, "invalid_request", "tool must be a string");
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
          sendError(res, 400, "invalid_request", "prompt must be a non-empty string");
          return;
        }
        if ("apiKey" in body) {
          sendError(res, 400, "invalid_request", "do not send API keys to Butler; use apiKeyEnv in config");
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
          sendError(res, 400, "invalid_request", "maxSteps must be a finite number");
          return;
        }
        if (body.auto !== undefined && typeof body.auto !== "boolean") {
          sendError(res, 400, "invalid_request", "auto must be a boolean");
          return;
        }
        const browserSpace = parseBrowserSpace(body.browserSpace);
        const task = service.startTask({
          prompt: body.prompt,
          provider: providerPatch,
          ...(typeof body.maxSteps === "number" ? { maxSteps: Math.min(Math.max(Math.floor(body.maxSteps), 1), 100) } : {}),
          ...(typeof body.auto === "boolean" ? { auto: body.auto } : {}),
          ...(browserSpace !== undefined ? { browserSpace } : {}),
        });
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
          if (!task) sendError(res, 404, "not_found", "task not found");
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
          sendError(res, 400, "confirmation_required", `T3 approval needs typed confirmation: send confirmation="${digest.slice(0, 8)}" in the request body`);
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
          sendError(res, 404, "not_found", "transcript not found");
          return;
        }
        sendText(res, 200, readFileSync(task.transcriptPath, "utf8"), "application/x-ndjson; charset=utf-8");
        return;
      }
      sendError(res, 404, "not_found", "route not found");
    } catch (error) {
      if (error instanceof BadRequestError || error instanceof InvalidBrowserSpaceError) sendError(res, 400, "invalid_request", error.message);
      else if (error instanceof BrowserSpaceInUseError) sendError(res, 409, "browser_space_in_use", error.message);
      else sendError(res, 500, "internal_error", error instanceof Error ? error.message : String(error));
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
