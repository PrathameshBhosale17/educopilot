/* Phase 1 workbench: Req 1.1–1.6, 4.2–5.4, 7.1. Properties 1–3, 13–16.
   Untrusted strings are rendered only with textContent. */
const $ = id => document.getElementById(id);
let config, sessionId = sessionStorage.getItem('forberag-session') || sessionStorage.getItem('atlas-session');
let sending = false, chatReady = false;
async function api(path, method='GET', body) {
  const response = await fetch('/api/v1'+path, {method,headers:{'Content-Type':'application/json'},body:body === undefined ? undefined : JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) {
    const detail = typeof data.detail === 'string' ? data.detail : (data.detail || []).map(e=>e.loc.join('.')+': '+e.msg).join('\n');
    throw new Error(detail || 'The request could not be completed.');
  }
  return data;
}
function message(id,text,error=false) { $(id).textContent=text; $(id).classList.toggle('error',error); }
async function action(button,feedback,fn) {
  button.disabled=true;
  try { await fn(); } catch(error) {message(feedback,error.message,true);} finally {button.disabled=false;}
}
async function refresh() {
  try {
    config=await api('/foundation');
    $('mode').textContent=config.mode==='external'?'External services':(config.persistent?'Persistent local Qdrant':'In-memory storage');
    $('mode-note').textContent=config.mode==='external'?'Qdrant and Redis use your configured services. Chat uses Ollama.':(config.persistent?'Qdrant documents persist on disk. Conversation memory resets on restart.':'Document and conversation storage reset on restart.');
    for (const service of ['qdrant','redis']) {const el=$(service+'-status');el.textContent=config.services[service]==='up'?'Connected':'Unavailable';el.classList.toggle('down',config.services[service]!=='up');}
    $('top-k').max=config.limits.top_k_max || 50;
    $('top-k').value=Math.min(Number($('top-k').value), Number($('top-k').max));
    $('ttl-label').textContent=`${config.limits.session_ttl_seconds / 60} min expiry · ${config.limits.conversation_max_turns} recent turns`;
    $('limits-label').textContent=`${config.limits.batch_cap} chunks / batch · ${config.limits.vector_size} dimensions`;
    $('laya-status').textContent=!config.laya?.enabled?'LAYA is off. Install requirements-laya.txt and set LAYA_ENABLED=true to run local decisions.':
      !config.laya.installed?'LAYA is enabled but the package is missing. Install requirements-laya.txt.':'LAYA is enabled. Ask a question to compare its selection with baseline retrieval.';
  } catch(error) { $('mode').textContent='Connection unavailable'; $('mode-note').textContent='Could not reach the application. Check that the server is running, then refresh.'; }
}
$('refresh').onclick=refresh;
function sourceDisclosure(sources) {
  if(!sources?.length) return null;
  const details=document.createElement('details');details.className='chat-sources';
  const summary=document.createElement('summary');summary.textContent=`View sources (${sources.length})`;details.append(summary);
  const list=document.createElement('div');list.className='source-list';
  sources.forEach((source,index)=>{const item=document.createElement('article');item.className='source-item';
    const position=source.metadata?.source_type==='video' && Number.isFinite(source.metadata?.start_seconds)
      ? ` · ${Math.floor(source.metadata.start_seconds/60)}:${String(Math.floor(source.metadata.start_seconds%60)).padStart(2,'0')}`:'';
    const heading=document.createElement('strong');heading.textContent=`${index+1}. ${source.metadata?.source || source.metadata?.okf_path || source.metadata?.title || 'Document'}${position}`;
    const score=document.createElement('span');score.textContent=Number.isFinite(source.score)?`Search score ${source.score.toFixed(2)}`:'';
    const text=document.createElement('p');text.textContent=source.text;
    item.append(heading,score,text);list.append(item);});
  details.append(list);return details;
}
function displayAnswer(answer,sources=[]) {
  return String(answer || '').replace(/\[([a-f0-9]{32}:\d+)\]/gi,(_,id)=>{
    const index=sources.findIndex(source=>source.chunk_id===id);
    return index<0?'':`[${index+1}]`;
  });
}
function renderTurn(turn) {
  const user=document.createElement('article');user.className='chat-message user-message';
  const userLabel=document.createElement('strong');userLabel.textContent='YOU';const userText=document.createElement('p');userText.textContent=turn.query;user.append(userLabel,userText);
  const assistant=document.createElement('article');assistant.className='chat-message assistant-message';
  const assistantLabel=document.createElement('strong');assistantLabel.textContent='FORBERAG';const answer=document.createElement('p');answer.textContent=displayAnswer(turn.answer,turn.sources);assistant.append(assistantLabel,answer);
  const disclosure=sourceDisclosure(turn.sources);if(disclosure) assistant.append(disclosure);
  $('history').append(user,assistant);
}
function showHistory(history) {
  $('session-label').textContent=history.session_id;
  $('history').replaceChildren();
  if(!history.available){message('memory-message','Redis unavailable: continuing without session context.',true);return;}
  if(!history.exists){message('memory-message','Session expired or unknown. Create a new session.',true);return;}
  if(history.summary){const el=document.createElement('aside');el.className='chat-summary';el.textContent='Earlier conversation summary · '+history.summary;$('history').append(el);}
  for(const turn of history.turns) renderTurn(turn);
  if(!history.turns.length){const p=document.createElement('p');p.className='muted';p.textContent='Session created. Send a message to start chatting.';$('history').append(p);}
}
function requireSession(){if(!sessionId)throw new Error('Create a new session first.');return '/sessions/'+sessionId;}
$('new-session').onclick=()=>action($('new-session'),'memory-message',async()=>{
  const history=await api('/sessions','POST');sessionId=history.session_id;sessionStorage.setItem('forberag-session',sessionId);
  message('memory-message','New isolated conversation created.');showHistory(history);
});
$('turn-form').onsubmit=event=>{event.preventDefault();action(event.submitter,'memory-message',async()=>{
  if(sending) return;
  const query=$('query').value.trim();
  if(!query) throw new Error('Enter a message first.');
  sending=true;$('new-session').disabled=true;$('history-refresh').disabled=true;
  $('send-chat').textContent='Generating reply...';message('memory-message','Gemma is thinking. The first reply may take longer while the model loads.');
  try {
    const data=await api('/chat','POST',{query,session_id:sessionId || null,
      retrieval_config:{top_k:Number($('chat-top-k').value)}});
    sessionId=data.session_id;sessionStorage.setItem('forberag-session',sessionId);
    if(data.saved) {showHistory(data.history);message('memory-message',`Reply from ${data.model}. Conversation saved.`);}
    else {
      $('session-label').textContent=sessionId;
      renderTurn({query,answer:data.answer,sources:data.sources || []});
      message('memory-message','Reply received, but session memory is unavailable or expired. This turn was not saved.',true);
    }
    if(data.context?.omitted_chunks || data.context?.omitted_turns) {
      message('memory-message',`Context window: ${data.context.omitted_chunks} chunks and ${data.context.omitted_turns} older turns omitted.`);
    }
    showLaya(data.laya);
    $('query').value='';$('history').scrollTop=$('history').scrollHeight;
  } finally {sending=false;$('new-session').disabled=false;$('history-refresh').disabled=false;$('send-chat').textContent='Send message';}
});};
$('history-refresh').onclick=()=>action($('history-refresh'),'memory-message',async()=>{message('memory-message','');showHistory(await api(requireSession()+'/history'));});
async function init(){await refresh();if(sessionId){try{showHistory(await api(requireSession()+'/history'));}catch(e){message('memory-message',e.message,true);}}}
async function refreshChat(){
  try {
    const status=await api('/chat/status');chatReady=status.status==='ready';
    $('ollama-status').textContent=`${status.model} · ${status.detail}`;
  } catch(e){chatReady=false;$('ollama-status').textContent='Cannot reach the chat service. Check that the app is running.';}
  $('send-chat').disabled=!chatReady || sending;
}
refreshChat();setInterval(refreshChat,3000);
init();
function showLaya(result) {
  if (!result) return;
  const baseline=result.baseline_ids || [], selected=result.selected_ids || [];
  const labels=new Map((result.scores || []).map((item,index)=>[item.chunk_id,`Passage ${index+1}`]));
  if(!labels.size) baseline.forEach((id,index)=>labels.set(id,`Passage ${index+1}`));
  const names=ids=>ids.length?ids.map(id=>labels.get(id)||'Passage').join(', '):'No passages';
  $('laya-baseline').textContent=names(baseline);
  $('laya-selected').textContent=names(selected);
  $('laya-time').textContent=result.status==='applied'?`${result.latency_ms} ms`:'—';
  const status={applied:'LAYA scored this query’s retrieved passages.',disabled:'LAYA is disabled; baseline retrieval was used.',no_candidates:'No eligible passages were found.',busy:'LAYA is busy; baseline retrieval was used.',unavailable:'LAYA was unavailable; baseline retrieval was used.'};
  $('laya-status').textContent=status[result.status] || 'Decision status unknown.';
  const overlap=selected.filter(id=>baseline.includes(id)).length;
  $('laya-comparison').textContent=result.status==='applied'?
    `${overlap} of ${baseline.length} baseline passages retained. ${result.reason || (result.changed?'Evidence order changed.':'Evidence selection was unchanged.')} Passage scores are ranking signals, not proof of answer quality.`:
    'No LAYA versus baseline quality comparison is available for this request.';
  const box=$('laya-candidates');box.replaceChildren();
  $('laya-judgment').hidden=result.status!=='applied';
  if(result.status!=='applied') return;
  for(const [index,item] of (result.scores || []).entries()) {
    const row=document.createElement('label');row.className='laya-candidate';
    const check=document.createElement('input');check.type='checkbox';check.value=item.chunk_id;
    const label=document.createElement('span');label.textContent=`Passage ${index+1} · LAYA score ${item.probability.toFixed(3)}`;
    const passage=document.createElement('small');passage.textContent=item.text || '';
    row.append(check,label,passage);box.append(row);
  }
  const update=()=>{
    const judged=new Set([...box.querySelectorAll('input:checked')].map(input=>input.value));
    const p=ids=>ids.length?(ids.filter(id=>judged.has(id)).length/ids.length*100).toFixed(0):'—';
    $('laya-precision').textContent=`Judged precision@${selected.length}: baseline ${p(baseline)}% · LAYA ${p(selected)}%. Unchecked passages count as irrelevant.`;
  };
  box.onchange=update;
  $('laya-precision').textContent='Select the passages you judge relevant to compare precision.';
}
