/* Phase 1 workbench: Req 1.1–1.6, 4.2–5.4, 7.1. Properties 1–3, 13–16.
   Untrusted strings are rendered only with textContent. */
const $ = id => document.getElementById(id);
let config, sessionId = sessionStorage.getItem('atlas-session');
let sending = false, chatReady = false;
const samples = [
  {chunk_id:'sample-01',document_id:'retrieval-notes',text:'Retrieval-augmented generation finds source chunks and supplies them as context for a language model.',metadata:{title:'Retrieval fundamentals',page:1}},
  {chunk_id:'sample-02',document_id:'vector-guide',text:'Qdrant stores vectors and metadata in collections. Similarity search ranks chunks by distance from a query vector.',metadata:{title:'Working with vectors',page:2}},
  {chunk_id:'sample-03',document_id:'memory-guide',text:'Redis keeps isolated conversation sessions. Each saved turn refreshes the expiry, and older turns are summarized.',metadata:{title:'Conversation memory',page:1}}
];
function vector(index) {
  const v = Array(config.limits.vector_size).fill(0);
  // Samples remain valid even when a user configures fewer than three dimensions.
  v[index % v.length] = 1;
  if (v.length > 3) v[3] = .2;
  return v;
}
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
function collectionPath() {
  const name=$('collection').value.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) throw new Error('Use letters, numbers, underscores or hyphens for the collection name.');
  return '/collections/'+encodeURIComponent(name);
}
async function refresh() {
  try {
    config=await api('/foundation');
    $('mode').textContent=config.mode==='demo'?'● In-memory demo':'● External services';
    $('mode-note').textContent=config.mode==='demo'?'Demo storage · Data resets when the app restarts. AI chat runs locally through Ollama.':'External storage · Qdrant and Redis use your configured services. Chat uses Ollama.';
    for (const service of ['qdrant','redis']) {const el=$(service+'-status');el.textContent=config.services[service]==='up'?'Connected':'Unavailable';el.classList.toggle('down',config.services[service]!=='up');}
    $('ttl-label').textContent=`${config.limits.session_ttl_seconds / 60} min expiry · ${config.limits.conversation_max_turns} recent turns`;
    $('limits-label').textContent=`${config.limits.batch_cap} chunks / batch · ${config.limits.vector_size} dimensions`;
  } catch(error) { $('mode').textContent='Connection unavailable'; $('mode-note').textContent='Could not reach the application. Check that the server is running, then refresh.'; }
}
function requireConfig(){if(!config)throw new Error('Load the runtime configuration first using Refresh status.');}
$('refresh').onclick=refresh;
$('seed').onclick=()=>action($('seed'),'storage-message',async()=>{
  requireConfig();const data=await api(collectionPath()+'/chunks','POST',{chunks:samples.map((s,i)=>({...s,vector:vector(i)}))});
  message('storage-message',`${data.stored} chunks stored. You can now run a vector search.`);
});
$('search').onclick=()=>action($('search'),'storage-message',async()=>{
  requireConfig();const data=await api(collectionPath()+'/search','POST',{vector:vector(Number($('topic').value)),top_k:Number($('top-k').value),score_threshold:Number($('threshold').value)});
  $('results').replaceChildren();$('result-count').textContent=`${data.results.length} results`;
  if (!data.results.length) {const p=document.createElement('p');p.className='muted';p.textContent='No chunks matched. Lower the minimum score or load the sample chunks.';$('results').append(p);}
  for (const result of data.results) {
    const card=$('result-template').content.cloneNode(true);
    card.querySelector('.result-title').textContent=result.metadata.title || result.chunk_id;
    card.querySelector('.score').textContent=result.score.toFixed(3)+' score';
    card.querySelector('.result-text').textContent=result.text;
    card.querySelector('.result-meta').textContent=`${result.document_id} / ${result.chunk_id}`;
    $('results').append(card);
  }
  message('storage-message','Search complete. Results reflect the supplied sample vectors.');
});
$('delete').onclick=()=>action($('delete'),'storage-message',async()=>{
  await api(collectionPath()+'/documents/'+encodeURIComponent($('delete-doc').value),'DELETE');
  message('storage-message','Document chunks deleted. Run search again to update results.');
  $('results').replaceChildren();$('result-count').textContent='Search again to refresh';
});
function showHistory(history) {
  $('session-label').textContent=history.session_id;
  $('history').replaceChildren();
  if(!history.available){message('memory-message','Redis unavailable: continuing without session context.',true);return;}
  if(!history.exists){message('memory-message','Session expired or unknown. Create a new session.',true);return;}
  if(history.summary){const el=document.createElement('article');el.textContent='ROLLING SUMMARY\n'+history.summary;$('history').append(el);}
  for(const turn of history.turns){const el=document.createElement('article');for(const [label,text] of [['USER',turn.query],['ASSISTANT',turn.answer]]){const strong=document.createElement('strong');strong.textContent=label;const p=document.createElement('p');p.textContent=text;el.append(strong,p);}$('history').append(el);}
  if(!history.turns.length){const p=document.createElement('p');p.className='muted';p.textContent='Session created. Send a message to start chatting.';$('history').append(p);}
}
function requireSession(){if(!sessionId)throw new Error('Create a new session first.');return '/sessions/'+sessionId;}
$('new-session').onclick=()=>action($('new-session'),'memory-message',async()=>{
  const history=await api('/sessions','POST');sessionId=history.session_id;sessionStorage.setItem('atlas-session',sessionId);
  $('resolved').hidden=true;message('memory-message','New isolated session created.');showHistory(history);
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
      const el=document.createElement('article');el.textContent='USER\n'+query+'\n\nASSISTANT\n'+data.answer;$('history').append(el);
      message('memory-message','Reply received, but session memory is unavailable or expired. This turn was not saved.',true);
    }
    $('query').value='';$('history').scrollTop=$('history').scrollHeight;
  } finally {sending=false;$('new-session').disabled=false;$('history-refresh').disabled=false;$('send-chat').textContent='Send message';}
});};
$('history-refresh').onclick=()=>action($('history-refresh'),'memory-message',async()=>{message('memory-message','');showHistory(await api(requireSession()+'/history'));});
$('resolve').onclick=()=>action($('resolve'),'memory-message',async()=>{
  const data=await api(requireSession()+'/resolve','POST',{query:$('followup').value});$('resolved').textContent=data.resolved_query;$('resolved').hidden=false;
});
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
