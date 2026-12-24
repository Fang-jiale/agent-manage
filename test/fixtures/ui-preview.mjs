// Isolated, in-memory UI fixture. Never connects to a real gateway or database.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../static');
const time = Date.now();
const agents = [
  { agent_id:'research', id:'research', name:'研发智能体', owner_id:'demo', brand_id:'code', online:true, busy:false, last_seen:new Date().toISOString(), approval_status:'approved', status:'online', state:'running', conn_type:'stdio', launch_cmd:'node /demo/code-agent.mjs', capabilities:[], platform:{os:'linux',arch:'arm64'}, last_heartbeat:new Date().toISOString() },
  { agent_id:'docs', id:'docs', name:'文档智能体', owner_id:'demo', brand_id:'docs', online:false, busy:false, last_seen:new Date().toISOString(), approval_status:'approved', status:'offline', state:'failed', error:'知识库服务暂时不可达，请检查服务地址。', conn_type:'http', launch_cmd:'http://127.0.0.1:9900', platform:{os:'linux',arch:'arm64'}, capabilities:[] }
];
const products = [
  { brand:'code', brand_id:'code', name:'代码审阅', description:'分析项目结构，检查变更并解释代码。', kind:'stdio', installed_version:'1.2.0', remote_version:'1.2.0-rc.1', has_instance:true, instance_from_install:true, platform_verified:true, remote_size:12000000 },
  { brand:'docs', brand_id:'docs', name:'文档整理', description:'将分散资料整理成可查阅的项目文档。', kind:'http', remote_version:'1.0.0', platform_verified:true, remote_size:6000000 },
  { brand:'knowledge', brand_id:'knowledge', name:'知识检索', description:'查询组织知识库，返回带来源的答案。', kind:'stdio', installed_version:'0.8.0', remote_version:'0.9.0', platform_verified:true, remote_size:14000000 },
  { brand:'windows-tool', brand_id:'windows-tool', name:'Windows 专用工具', description:'用于 Windows 环境的桌面自动化。', kind:'stdio', incompatible:true }
];
const users = [{id:'demo',name:'演示管理员',role:'admin',disabled:false,created_at:time,last_login_at:time},{id:'reviewer',name:'审阅人员',role:'user',disabled:false,created_at:time,last_login_at:time}];
const state = { configured:true, connected:true, gateway:'wss://demo.invalid:8443/ws/agent', gateway_base:'https://demo.invalid:8443', connector_id:'研发终端-07', hostname:'研发终端-07', config_path:'/demo/connector.json', products_dir:'/demo/products', platform:{os:'linux',arch:'arm64'}, active_tasks:1, pairing:{status:'idle'}, agents };
const sessions = [{id:'s1',agent_id:'research',title:'项目代码审阅',created_at:time,updated_at:time,message_count:0}];
// Real production pages consume these owner-scoped in-memory RPCs. No task
// content is executed: timers only update fixture messages and notifications.
agents.push(
  { ...agents[0], id:'testing', agent_id:'testing', name:'测试智能体', brand_id:'testing', status:'busy', busy:true, platform:{os:'windows',arch:'amd64'} },
  { ...agents[0], id:'ops', agent_id:'ops', name:'运维智能体', brand_id:'ops' },
  { ...agents[0], id:'analysis', agent_id:'analysis', name:'数据分析智能体', brand_id:'analysis' },
  { ...agents[0], id:'research-win', agent_id:'research-win', name:'研发智能体', brand_id:'code', platform:{os:'windows',arch:'amd64'} },
  { ...agents[0], id:'reviewer-agent', agent_id:'reviewer-agent', name:'审阅人员的智能体', owner_id:'reviewer' }
);
agents.forEach(a=>{a.platform={...a.platform,hostname:a.id==='research'?'研发终端-07':a.id==='research-win'?'研发终端-12':'演示终端-'+a.id};});
// Example product identities for the shipped UI's independent brand badges.
const previewBrands = {
  code: {brand_name:'YWCoder',logo_url:'/static/brand-ywcoder.svg'},
  docs: {brand_name:'DeepSeek',logo_url:'/static/brand-deepseek.svg'},
  testing: {brand_name:'Claude',logo_url:'/static/brand-claude.svg'},
  ops: {brand_name:'内网助手',logo_url:null},
  analysis: {brand_name:'DeepSeek',logo_url:'/static/brand-deepseek.svg'},
};
agents.forEach(a=>Object.assign(a,previewBrands[a.brand_id]||{}));
const histories = new Map(), activeTasks = new Map(), fixtureTimers = new Set();
const taskDelay = Math.max(10, Number(process.env.UI_PREVIEW_TASK_DELAY || 700));
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ownerFor = token => token === 'ui-reviewer-token' ? 'reviewer' : token === 'ui-fixture-token' ? 'demo' : null;
const ownerOf = session => session.owner_id || 'demo';
const later = (fn, delay=taskDelay) => { const timer=setTimeout(()=>{fixtureTimers.delete(timer);fn();},delay);fixtureTimers.add(timer);return timer; };
const waitingCount = task => task.content.chunks.filter(c=>(c.confirm_id||c.prompt_id||c.block_id)&&!c.answered&&!c.cancelled).length;
const infoOf = session => ({...session,owner_id:undefined,message_count:(histories.get(session.id)||[]).length});
const bump = session => {session.history_version=(session.history_version||0)+1;session.updated_at=Date.now();session.message_count=(histories.get(session.id)||[]).length;};
const appendMessage = (session,message) => {const rows=histories.get(session.id)||[];if(!rows.some(m=>m.id===message.id)){rows.push(message);histories.set(session.id,rows);bump(session);}};
sessions[0].history_version=1;
histories.set('s1',[{id:'fixture-user-running',role:'user',task_id:'fixture-running',content:{text:'审阅最近的代码变更'},created_at:time-60000}]);
sessions.push({id:'s2',agent_id:'testing',title:'等待确认的回归检查',created_at:time-60000,updated_at:time,history_version:1,message_count:1},
  {id:'reviewer-session',owner_id:'reviewer',agent_id:'reviewer-agent',title:'审阅人员的私有任务',created_at:time,updated_at:time,history_version:1,message_count:1});
histories.set('s2',[{id:'fixture-user-waiting',role:'user',task_id:'fixture-waiting',content:{text:'运行需要确认的演示检查'},created_at:time-60000}]);
histories.set('reviewer-session',[{id:'reviewer-user',role:'user',task_id:'reviewer-waiting',content:{text:'私有演示任务'},created_at:time}]);
function seedTask(id,sessionId,agentId,owner,waiting){
  const chunks=[{type:'text',content:[{type:'text',text:'正在进行本地演示检查，不执行任何真实命令。'}]}];
  if(waiting)chunks.push({type:'confirm_required',confirm_id:'confirm-'+id,content:[{type:'text',text:'允许继续演示检查？本页不会读取或修改真实文件。'}]});
  const task={task_id:id,session_id:sessionId,agent_id:agentId,owner,created_at:time,updated_at:time,status:waiting?'waiting':'running',content:{chunks}};
  activeTasks.set(id,task);return task;
}
seedTask('fixture-running','s1','research','demo',false);
seedTask('fixture-waiting','s2','testing','demo',true);
seedTask('reviewer-waiting','reviewer-session','reviewer-agent','reviewer',true);
// Optional fixture-only load scenario for reviewing pagination with real UI.
const extraTaskCount=Math.max(0,Math.min(100,Number(process.env.UI_PREVIEW_EXTRA_TASKS)||0));
for(let i=0;i<extraTaskCount;i++){
  const waiting=i%2===0,agentId=waiting?'testing':'research',sessionId='fixture-extra-session-'+i;
  sessions.push({id:sessionId,agent_id:agentId,title:(waiting?'待确认事项 ':'运行任务 ')+(i+1),created_at:time,updated_at:time,history_version:1,message_count:0});
  histories.set(sessionId,[]);seedTask('fixture-extra-task-'+String(i).padStart(3,'0'),sessionId,agentId,'demo',waiting);
}
let sockets;
const sendFixture = (socket,message) => {if(socket.readyState===1)socket.send(JSON.stringify({jsonrpc:'2.0',...message}));};
const notify = (owner,method,params) => {for(const socket of sockets?.clients||[])if(socket.fixtureOwner===owner)sendFixture(socket,{method,params});};
const taskChanged = (task,removed=false) => notify(task.owner,'task.changed',{task_id:task.task_id,session_id:task.session_id,...(removed?{removed:true}:{})});
const sessionChanged = session => notify(ownerOf(session),'session.changed',{session_id:session.id,agent_id:session.agent_id});
function finishFixtureTask(task,error){
  if(activeTasks.get(task.task_id)!==task)return;
  const session=sessions.find(s=>s.id===task.session_id);if(!session)return;
  for(const c of task.content.chunks)if(c.confirm_id&&!c.answered){c.cancelled=true;c.reason=error?'task_cancelled':'task ended';}
  if(!error)task.content.chunks.push({type:'text',content:[{type:'text',text:'\n演示任务已完成，没有执行真实命令。'}]});
  appendMessage(session,{id:'fixture-answer-'+task.task_id,role:'assistant',task_id:task.task_id,agent_id:task.agent_id,created_at:task.created_at,
    content:{chunks:task.content.chunks,duration_ms:Date.now()-task.created_at,...(error?{error}:{})}});
  activeTasks.delete(task.task_id);
  notify(task.owner,'admin.task.progress',{task_id:task.task_id,session_id:task.session_id,agent_id:task.agent_id,done:true,...(error?{error}:{})});
  taskChanged(task,true);sessionChanged(session);
}
function handleFixtureRpc(socket,msg){
  const p=msg.params||{},reply=result=>{if(msg.id)sendFixture(socket,{id:msg.id,result});},fail=(message,code=-32602,data)=>{if(msg.id)sendFixture(socket,{id:msg.id,error:{code,message,...(data?{data}:{})}});};
  if(msg.method==='auth'){
    socket.fixtureOwner=ownerFor(p.token);if(!socket.fixtureOwner){fail('unknown fixture token',-32001);return true;}
    reply({user:users.find(u=>u.id===socket.fixtureOwner)});sendFixture(socket,{method:'admin.agentList',params:{agents:agents.filter(a=>a.owner_id===socket.fixtureOwner)}});return true;
  }
  if(!socket.fixtureOwner){fail('authenticate first',-32001);return true;}
  if(msg.method==='task.list'&&failTaskList){fail('fixture task service unavailable',-32603);return true;}
  if(msg.method==='agent.list'&&failAgentRegistry){fail('fixture agent directory unavailable',-32603);return true;}
  const owned=socket.fixtureOwner,session=sessions.find(s=>s.id===(p.id||p.session_id)&&ownerOf(s)===owned);
  const active=[...activeTasks.values()].filter(t=>t.owner===owned);
  if(msg.method==='session.list'){
    const rows=sessions.filter(s=>ownerOf(s)===owned&&(!p.agent_id||s.agent_id===p.agent_id)).map(infoOf),version=hash(rows);
    reply(p.if_version===version?{not_modified:true,version}:{sessions:rows,version});return true;
  }
  if(msg.method==='session.create'){
    if(!agents.some(a=>a.id===p.agent_id&&a.owner_id===owned)){fail('agent not owned');return true;}
    const created={id:crypto.randomUUID(),owner_id:owned,agent_id:p.agent_id,title:p.title||'新会话',created_at:Date.now(),updated_at:Date.now(),history_version:1,message_count:0};
    sessions.push(created);histories.set(created.id,[]);writes++;reply(infoOf(created));sessionChanged(created);return true;
  }
  if(msg.method==='session.info'){
    if(!session){fail('session not found');return true;}
    const has_active_tasks=active.some(t=>t.session_id===session.id);
    reply(p.if_version===session.history_version?{not_modified:true,history_version:session.history_version,has_active_tasks}:{session:infoOf(session),has_active_tasks});return true;
  }
  if(['session.rename','session.set_workdir','session.clear','session.delete'].includes(msg.method)){
    if(!session){fail('session not found');return true;}
    if(['session.clear','session.delete'].includes(msg.method)&&active.some(t=>t.session_id===session.id)){fail('session has active tasks');return true;}
    if(msg.method==='session.rename')session.title=p.title;
    if(msg.method==='session.set_workdir')session.workdir=p.workdir||null;
    if(msg.method==='session.clear')histories.set(session.id,[]);
    bump(session);writes++;reply({status:'ok',workdir:session.workdir});
    if(msg.method==='session.delete'){sessions.splice(sessions.indexOf(session),1);histories.delete(session.id);}
    notify(owned,'session.changed',{session_id:session.id,agent_id:session.agent_id,...(msg.method==='session.delete'?{deleted:true}:{}),...(msg.method==='session.clear'?{messages_cleared:true}:{})});return true;
  }
  if(msg.method==='message.list'){
    if(!session){fail('session not found');return true;}
    const rows=histories.get(session.id)||[],running=active.filter(t=>t.session_id===session.id);
    if(p.before===undefined&&!running.length&&p.if_version===session.history_version)reply({not_modified:true,history_version:session.history_version,total:rows.length});
    else reply({messages:rows.filter(m=>p.before===undefined||m.created_at<p.before||(m.created_at===p.before&&p.before_id&&m.id<p.before_id)).slice(-Math.min(p.limit||50,200)),
      total:rows.length,history_version:session.history_version,active_tasks:running.map(({owner,...task})=>task)});
    return true;
  }
  if(msg.method==='task.list'){
    if(p.owner_id!==undefined){fail('owner_id is not allowed');return true;}
    if(p.status&&!['active','running','waiting'].includes(p.status)){fail('invalid task status');return true;}
    if(p.limit!==undefined&&(!Number.isInteger(p.limit)||p.limit<1||p.limit>200)){fail('limit must be an integer from 1 to 200');return true;}
    if(p.cursor&&p.if_version!==undefined){fail('cursor and if_version are mutually exclusive');return true;}
    const rows=active.map(({task_id,session_id,agent_id,created_at,updated_at,status,...task})=>({task_id,session_id,agent_id,created_at,updated_at,status,waiting_count:waitingCount(task)})).sort((a,b)=>a.task_id.localeCompare(b.task_id));
    const counts={running:rows.filter(t=>t.status==='running').length,waiting:rows.filter(t=>t.status==='waiting').length},version=hash(rows);
    let offset=0;if(p.cursor){try{const c=JSON.parse(Buffer.from(p.cursor,'base64url'));if(c.version!==version){fail('stale task cursor',-32602,{reason:'cursor_expired'});return true;}offset=c.offset;}catch{fail('invalid task cursor');return true;}}
    if(p.if_version===version&&!p.cursor){reply({tasks:[],counts,version,not_modified:true});return true;}
    const filtered=rows.filter(t=>!p.status||p.status==='active'||t.status===p.status),limit=Math.max(1,Math.min(p.limit||50,200));
    reply({tasks:filtered.slice(offset,offset+limit),counts,version,...(offset+limit<filtered.length?{next_cursor:Buffer.from(JSON.stringify({version,offset:offset+limit})).toString('base64url')}:{})});return true;
  }
  if(msg.method==='task.create'){
    if(!session||session.agent_id!==p.agent_id||!agents.some(a=>a.id===p.agent_id&&a.owner_id===owned&&a.online)){fail('session or online agent not found');return true;}
    if(activeTasks.has(p.task_id)){fail('task already exists');return true;}
    const task=seedTask(p.task_id,session.id,p.agent_id,owned,false);task.created_at=task.updated_at=Date.now();writes++;
    appendMessage(session,{id:p.metadata?.client_message_id||'user-'+p.task_id,role:'user',task_id:p.task_id,content:{text:p.content||'',attachments:p.metadata?.attachments||[]},created_at:Date.now()});
    reply({task_id:p.task_id,status:'accepted'});taskChanged(task);sessionChanged(session);
    later(()=>{if(!activeTasks.has(task.task_id))return;notify(owned,'admin.task.progress',{task_id:task.task_id,session_id:task.session_id,agent_id:task.agent_id,type:'text',content:[{type:'text',text:'正在进行本地演示检查。'}],done:false});
      if(/确认|审批|approval/i.test(p.content||'')){task.status='waiting';task.updated_at=Date.now();const chunk={type:'confirm_required',confirm_id:'confirm-'+task.task_id,content:[{type:'text',text:'允许继续？本页只模拟执行。'}]};task.content.chunks.push(chunk);notify(owned,'admin.task.progress',{task_id:task.task_id,session_id:task.session_id,agent_id:task.agent_id,...chunk});taskChanged(task);}
      else later(()=>finishFixtureTask(task),taskDelay*2);});return true;
  }
  if(msg.method==='task.respond'||msg.method==='task.cancel'){
    const task=activeTasks.get(p.task_id);if(!task||task.owner!==owned||(p.session_id&&p.session_id!==task.session_id)){fail('task not found');return true;}
    if(msg.method==='task.cancel'){writes++;reply({task_id:task.task_id,status:'cancelling'});later(()=>finishFixtureTask(task,'演示：任务已取消'));return true;}
    const chunk=task.content.chunks.find(c=>(p.confirm_id&&c.confirm_id===p.confirm_id)||(p.prompt_id&&c.prompt_id===p.prompt_id)||(p.block_id&&c.block_id===p.block_id));
    if(!chunk||chunk.answered||chunk.cancelled){fail('interaction not pending');return true;}
    writes++;chunk.answered=true;chunk.answer=p.response;task.status='running';task.updated_at=Date.now();
    reply({task_id:task.task_id,session_id:task.session_id,confirm_id:p.confirm_id,status:'accepted'});taskChanged(task);later(()=>finishFixtureTask(task),taskDelay*2);return true;
  }
  return false;
}
let failState = false, failCatalog = false, failTaskList = false, failAgentRegistry = false, writes = 0;
const server = http.createServer(async (req,res) => {
  const url = new URL(req.url,'http://localhost');
  const json = (value, code=200) => {res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  if(url.pathname==='/__fixture' && req.method==='POST') {
    let raw='';for await(const chunk of req)raw+=chunk;const control=JSON.parse(raw||'{}');
    if(control.failState!==undefined)failState=control.failState;if(control.failCatalog!==undefined)failCatalog=control.failCatalog;
    if(control.failTaskList!==undefined)failTaskList=!!control.failTaskList;if(control.failAgentRegistry!==undefined)failAgentRegistry=!!control.failAgentRegistry;
    if(control.configured!==undefined)state.configured=control.configured;
    return json({writes,failState,failCatalog});
  }
  if(url.pathname==='/auth/config')return json({});
  if(url.pathname==='/auth/me'){const owner=ownerFor((req.headers.authorization||'').replace(/^Bearer /,''));return owner?json({user:users.find(u=>u.id===owner)}):json({error:'fixture login required'},401);}
  if(url.pathname==='/auth/login'){let raw='';for await(const chunk of req)raw+=chunk;let body={};try{body=JSON.parse(raw);}catch{}const user=users.find(u=>u.id===(body.name||body.username));return user?json({token:user.id==='reviewer'?'ui-reviewer-token':'ui-fixture-token',user}):json({error:'Use demo / demo or reviewer / reviewer'},401);}
  if(url.pathname==='/api/state')return failState?json({error:'fixture outage'},503):json(state);
  if(url.pathname==='/api/product-catalog')return failCatalog?json({error:'fixture outage'},503):json({products});
  if(url.pathname==='/api/activities')return json({activities:[{id:'one',title:'更新知识检索',stage:'下载与校验安装包',status:'running',updated_at:time},{id:'two',title:'启用文档智能体',stage:'启用失败',status:'failed',error:'无法连接知识库服务',updated_at:time-60000},{id:'three',title:'连接组织',stage:'接入成功',status:'done',updated_at:time-120000}]});
  if(url.pathname==='/api/brands')return json({brands:[{id:'code',name:'代码审阅',conn_type:'stdio'}]});
  if(url.pathname.startsWith('/api/') && req.method!=='GET') {
    writes++; let raw='';for await(const part of req)raw+=part;
    if(url.pathname==='/api/settings/products-dir')state.products_dir=JSON.parse(raw).dir;
    setTimeout(()=>json({status:'ok',products_dir:state.products_dir,agent_id:'fixture-agent'}),700);return;
  }
  if(url.pathname==='/clients/catalog')return json({releases:['win-x64','win7-x64','linux-arm64','linux-x64-web'].map((target,i)=>({target,label:['Windows 10/11 · 64 位','Windows 7 · 64 位兼容版','麒麟 ARM64 · 解压版','Linux x64 · Web 管理版'][i],version:'1.1.2',file:'demo-'+target+(target.startsWith('win')?'.exe':'.tar.gz'),size:84000000,sha256:'a'.repeat(64),tested:false}))});
  if(url.pathname==='/products/catalog')return json({products:[]});
  const mapped={'/':'index.html','/client':'client.html','/admin':'admin.html','/clients':'downloads.html','/docs':'docs.html','/sw.js':'sw.js'};
  const name=mapped[url.pathname]||(url.pathname.startsWith('/static/')?url.pathname.slice(8):null);
  if(!name||name.includes('/')||name.includes('..')){res.writeHead(404);res.end();return;}
  try {
    let body=await fs.readFile(path.join(root,name));
    if(name==='index.html')body=Buffer.from(body.toString().replace('<body>', '<body>\n<style id="fixture-preview-style">body{padding-top:30px}#app{height:calc(100vh - 30px);height:calc(100dvh - 30px)}#agentDrawer{top:30px;height:calc(100vh - 30px);height:calc(100dvh - 30px)}#fixtureDemoLabel{position:fixed;inset:0 0 auto;height:30px;display:flex;align-items:center;justify-content:center;background:#fff4cf;color:#554118;border-bottom:1px solid #e5cc7b;font:12px/1.3 system-ui,sans-serif;z-index:10000;text-align:center}</style><div id="fixtureDemoLabel" role="note">隔离演示数据，不接真实网关 · 任务与确认仅在本机模拟</div>'));
    const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.png':'image/png','.webp':'image/webp','.svg':'image/svg+xml','.webmanifest':'application/manifest+json'};
    res.writeHead(200,{'Content-Type':types[path.extname(name)]||'application/octet-stream','Cache-Control':'no-store'});res.end(body);
  }catch{res.writeHead(404);res.end();}
});
sockets=new WebSocketServer({server});
sockets.on('connection',socket=>socket.on('message',raw=>{
  const msg=JSON.parse(raw), p=msg.params||{};let result={};
  if(handleFixtureRpc(socket,msg))return;
  if(msg.method==='admin.overview')result={users_total:2,agents_total:2,agents_online:1,users_connected:1,tasks_active:1};
  if(msg.method==='session.list')result={sessions};
  if(msg.method==='session.create'){const session={id:'s'+(sessions.length+1),agent_id:p.agent_id,title:p.title||'新会话',created_at:Date.now(),updated_at:Date.now(),message_count:0};sessions.push(session);result=session;}
  if(msg.method==='session.info')result={session:sessions.find(s=>s.id===p.id)};
  if(msg.method==='session.set_workdir'){const session=sessions.find(s=>s.id===p.id);if(session)session.workdir=p.workdir;}
  if(msg.method==='message.list')result={messages:[],total:0};
  if(msg.method==='group.list')result={groups:[]};
  if(msg.method==='user.list')result={users,total:users.length};
  if(msg.method==='agent.list'){const filtered=agents.filter(a=>(!p.status||(p.status==='offline'?!a.online:a.online))&&(!p.owner_id||a.owner_id===p.owner_id));result={agents:filtered.slice(p.offset||0,(p.offset||0)+(p.limit||100)),total:filtered.length};}
  if(msg.method==='brand.list')result={brands:[]};
  if(msg.method==='device_key.list')result={keys:[]};
  if(msg.method==='pairing.list')result={codes:[]};
  if(msg.method==='connector.pending.list')result={connectors:[]};
  if(msg.method==='connector.list')result={connectors:[]};
  if(msg.method==='pairing.create')result={id:'fixture-pair',code:'DEMO-PAIR',expires_at:Date.now()+(p.ttl_seconds||86400)*1000};
  if(msg.id)socket.send(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
  if(msg.method==='auth')socket.send(JSON.stringify({jsonrpc:'2.0',method:'admin.agentList',params:{agents}}));
}));
server.listen(Number(process.env.UI_PREVIEW_PORT||8766),'127.0.0.1',()=>{
  const address='http://127.0.0.1:'+server.address().port;
  console.log('Isolated production UI fixture: '+address+'/ (demo / demo; reviewer / reviewer). All tasks are simulated locally.');
  if(process.send)process.send({port:server.address().port});
});
process.on('SIGTERM',()=>{for(const timer of fixtureTimers)clearTimeout(timer);for(const socket of sockets.clients)socket.terminate();sockets.close();server.closeAllConnections();server.close(()=>process.exit(0));});
