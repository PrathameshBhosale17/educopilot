/* Phase 1 workbench: Req 1.1–1.6, 4.2–5.4, 7.1. Properties 1–3, 13–16.
   Untrusted strings are rendered only with textContent. */
const $ = id => document.getElementById(id);
let config, sessionId = sessionStorage.getItem('atlas-session');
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
  } catch(error) { $('mode').textContent='Connection unavailable'; $('mode-note').textContent='Could not reach the application. Check that the server is running, then refresh.'; }
}
$('refresh').onclick=refresh;
function sourceDisclosure(sources) {
  if(!sources?.length) return null;
  const details=document.createElement('details');details.className='chat-sources';
  const summary=document.createElement('summary');summary.textContent=`View sources (${sources.length})`;details.append(summary);
  const list=document.createElement('div');list.className='source-list';
  sources.forEach((source,index)=>{const item=document.createElement('article');item.className='source-item';
    const heading=document.createElement('strong');heading.textContent=`${index+1}. ${source.metadata?.source || source.document_id}`;
    const score=document.createElement('span');score.textContent=Number.isFinite(source.score)?`Relevance ${Math.round(source.score*100)}%`:'';
    const text=document.createElement('p');text.textContent=source.text;
    const id=document.createElement('small');id.textContent=source.chunk_id;item.append(heading,score,text,id);list.append(item);});
  details.append(list);return details;
}
function renderTurn(turn) {
  const user=document.createElement('article');user.className='chat-message user-message';
  const userLabel=document.createElement('strong');userLabel.textContent='YOU';const userText=document.createElement('p');userText.textContent=turn.query;user.append(userLabel,userText);
  const assistant=document.createElement('article');assistant.className='chat-message assistant-message';
  const assistantLabel=document.createElement('strong');assistantLabel.textContent='ATLAS';const answer=document.createElement('p');answer.textContent=turn.answer;assistant.append(assistantLabel,answer);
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
  const history=await api('/sessions','POST');sessionId=history.session_id;sessionStorage.setItem('atlas-session',sessionId);
  message('memory-message','New isolated conversation created.');showHistory(history);
});
$('turn-form').onsubmit=event=>{event.preventDefault();action(event.submitter,'memory-message',async()=>{
  if(sending) return;
  const query=$('query').value.trim();
  if(!query) throw new Error('Enter a message first.');
  sending=true;$('new-session').disabled=true;$('history-refresh').disabled=true;
  $('send-chat').textContent='Generating reply...';message('memory-message','Gemma is thinking. The first reply may take longer while the model loads.');
  try {
    const data=await api('/chat','POST',{query,session_id:sessionId || null});
    sessionId=data.session_id;sessionStorage.setItem('atlas-session',sessionId);
    if(data.saved) {showHistory(data.history);message('memory-message',`Reply from ${data.model}. Conversation saved.`);}
    else {
      $('session-label').textContent=sessionId;
      renderTurn({query,answer:data.answer,sources:data.sources || []});
      message('memory-message','Reply received, but session memory is unavailable or expired. This turn was not saved.',true);
    }
    if(data.context?.omitted_chunks || data.context?.omitted_turns) {
      message('memory-message',`Context window: ${data.context.omitted_chunks} chunks and ${data.context.omitted_turns} older turns omitted.`);
    }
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
