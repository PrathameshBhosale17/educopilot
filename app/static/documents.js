(() => {
'use strict';
const $ = id => document.getElementById(id);
let revision = 0, timer, pending = null, running = false, nextOffset = null, pagePoints = [];
const node = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
async function errorMessage(response) { const data = await response.json(); return typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail); }
function schedule(input) {
  revision++; pending = input; clearTimeout(timer);
  $('status').textContent = running ? 'Processing previous input; newest input is queued.' : 'Input received. Preparing chunks…';
  timer = setTimeout(processPending, 900);
}
$('text').addEventListener('input', () => { $('file').value = ''; schedule({body:$('text').value, filename:'pasted-text.txt'}); });
$('file').addEventListener('change', () => { const f = $('file').files[0]; if(f) { $('text').value = ''; schedule({body:f, filename:f.name}); clearTimeout(timer); processPending(); } });
$('retry').onclick = () => { const f = $('file').files[0]; schedule(f ? {body:f,filename:f.name} : {body:$('text').value,filename:'pasted-text.txt'}); clearTimeout(timer); processPending(); };
async function processPending() {
  if(running || !pending) return;
  const input = pending, version = revision; pending = null;
  if(typeof input.body === 'string' && !input.body.trim()) { $('status').textContent = 'Ready for your input.'; $('results').replaceChildren(); $('result-count').textContent = ''; return; }
  const isMedia = /\.(pdf|png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|m4a|mp3|wav|ogg|flac|mpe?g|mpga)$/i.test(input.filename || '');
  const sizeCap = isMedia ? 25*1024*1024 : 8*1024*1024;
  if(input.body.size > sizeCap) { $('status').textContent = 'Maximum file size is '+(sizeCap/1024/1024)+' MiB.'; return; }
  running = true; $('progress').value = 0; $('status').textContent = 'Extracting text and preparing embeddings…';
  let stored = false;
  try {
    const endpoint = /\.(md|zip)$/i.test(input.filename) ? '/api/v1/okf/ingest' : '/api/v1/documents/ingest';
    const response = await fetch(endpoint+'?filename='+encodeURIComponent(input.filename), {method:'POST',body:input.body});
    if(!response.ok) throw new Error(await errorMessage(response));
    const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', terminal = false;
    function receive(line) {
      if(!line.trim()) return; const event = JSON.parse(line);
      if(event.type === 'stored') { stored = true; terminal = true; }
      if(event.type === 'error') { terminal = true; throw new Error(event.message); }
      if(version !== revision) return;
      if(event.type === 'chunks') {
        $('results').replaceChildren(); $('result-count').textContent = '('+event.chunks.length+')';
        event.chunks.forEach((text,i) => { const card = node('article',''); card.className = 'result-card'; card.append(node('strong','Chunk '+(i+1)),node('p',text)); $('results').append(card); });
        $('status').textContent = 'Embedding with '+event.model+'…'; $('progress').max = event.chunks.length;
      } else if(event.type === 'progress') { $('progress').value = event.embedded; $('status').textContent = event.embedded+' / '+event.total+' chunks embedded. Saving follows…'; }
      else if(event.type === 'stored') {
        $('status').textContent = event.stored+' chunks saved in Qdrant. Document '+event.document_id;
        if(event.bundle_id) { const link=node('a',' Download OKF bundle'); link.href='/api/v1/okf/bundles/'+encodeURIComponent(event.bundle_id)+'/export'; $('status').append(link); }
      }
    }
    while(true) { const {value,done} = await reader.read(); if(done) break; buffer += decoder.decode(value,{stream:true}); const lines = buffer.split('\n'); buffer = lines.pop(); lines.forEach(receive); }
    buffer += decoder.decode(); receive(buffer); if(!terminal) throw new Error('Processing stream ended early. Retry the input.');
  } catch(error) { if(version === revision) $('status').textContent = error.message; }
  finally { running = false; if(stored) { await refreshStorage(); scheduleSimilarity(); } if(pending) processPending(); }
}
async function refreshStorage(offset = null) {
  $('storage-status').textContent = 'Reading Qdrant…';
  try {
    const params = new URLSearchParams(); if($('collections').value) params.set('collection',$('collections').value); if(offset) params.set('offset',offset);
    const response = await fetch('/api/v1/documents/storage?'+params); if(!response.ok) throw new Error(await errorMessage(response)); const data = await response.json();
    $('collections').replaceChildren(...data.collections.map(name => { const opt = node('option',name); opt.value=name; return opt; })); if(data.collection) $('collections').value = data.collection;
    $('storage-status').textContent = data.persistent ? 'Persistent Qdrant storage.' : 'In-memory Qdrant: data resets when the app restarts. Set QDRANT_LOCAL_PATH=data/qdrant or use external Qdrant to persist it.';
    $('stats').textContent = (data.count || 0)+' stored points · '+(data.dimensions || 0)+' dimensions · '+data.points.length+' points on this page';
    nextOffset=data.next_offset; $('more').hidden=!nextOffset; pagePoints=data.points; $('points').replaceChildren();
    data.points.forEach((point,i) => { const p=point.payload; const details=node('details',''); details.id='point-'+i; details.className='result-card'; details.append(node('summary',(p.source || p.document_id)+' / chunk '+(Number(p.index)+1)),node('p',p.text),node('pre','Point: '+point.id+'\nDocument: '+p.document_id+'\nModel: '+p.model),node('pre',JSON.stringify(point.vector))); $('points').append(details); });
    draw();
  } catch(error) { $('storage-status').textContent=error.message; }
}
function draw() { const canvas=$('map'), ctx=canvas.getContext('2d'); ctx.clearRect(0,0,canvas.width,canvas.height); if(!pagePoints.length) return; const values=pagePoints.flatMap(p=>p.vector.slice(0,32)), max=Math.max(.001,...values.map(Math.abs)); pagePoints.forEach((point,row)=>point.vector.slice(0,32).forEach((value,col)=>{ctx.fillStyle=value>=0 ? `rgba(24,107,170,${.12+.88*Math.abs(value)/max})` : `rgba(211,108,33,${.12+.88*Math.abs(value)/max})`; ctx.fillRect(col*canvas.width/32,row*canvas.height/pagePoints.length,canvas.width/32-1,Math.max(1,canvas.height/pagePoints.length-1));})); }
$('map').onclick = event => { if(!pagePoints.length)return; const rect=$('map').getBoundingClientRect(); const index=Math.min(pagePoints.length-1,Math.floor((event.clientY-rect.top)/rect.height*pagePoints.length)); const details=$('point-'+index); details.open=true; details.scrollIntoView({behavior:'smooth',block:'nearest'}); };
$('storage-refresh').onclick=()=>refreshStorage(); $('collections').onchange=()=>refreshStorage(); $('more').onclick=()=>refreshStorage(nextOffset); refreshStorage();

let queryRevision = 0, queryTimer, queryBusy = false, queryPending = false;
function scheduleSimilarity(immediate = false) {
  queryRevision++;
  clearTimeout(queryTimer);
  queryPending = false;
  $('similarity-results').replaceChildren();
  $('similarity-count').textContent = '';
  const query = $('similarity-query').value.trim();
  $('similarity-panel').hidden = !query;
  if (!query) { $('similarity-status').textContent = 'Enter a question or statement to compare with your stored content.'; return; }
  $('similarity-status').textContent = 'Waiting to compare your latest question...';
  queryTimer = setTimeout(() => { queryPending = true; searchSimilarity(); }, immediate ? 0 : 450);
}
async function searchSimilarity() {
  if (queryBusy || !queryPending) return;
  queryPending = false;
  const version = queryRevision;
  const query = $('similarity-query').value.trim();
  if (!query) return;
  if (!$('top-k').reportValidity() || !$('threshold').reportValidity()) return;
  queryBusy = true;
  $('similarity-status').textContent = 'Embedding your question and searching Qdrant...';
  try {
    const response = await fetch('/api/v1/documents/similarity', {method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({query, top_k: Number($('top-k').value), minimum_score: Number($('threshold').value)})});
    if (!response.ok) throw new Error(await errorMessage(response));
    const data = await response.json();
    if (version !== queryRevision) return;
    $('similarity-results').replaceChildren();
    $('similarity-count').textContent = data.results.length + ' matches';
    for (const [index, result] of data.results.entries()) {
      const card = node('article', ''); card.className = 'result-card';
      const heading = node('div', ''); heading.className = 'result-card-heading';
      const title = node('span', `${index + 1}. ${result.metadata.source || result.document_id} / chunk ${Number(result.metadata.index) + 1}`);
      const score = node('span', result.score.toFixed(4) + ' cosine'); score.className = 'score';
      heading.append(title, score);
      const text = node('p', result.text); text.className = 'result-text';
      const meter = document.createElement('meter'); meter.min = -1; meter.max = 1; meter.value = result.score;
      meter.setAttribute('aria-label', 'Cosine similarity ' + result.score.toFixed(4));
      const source = node('div', result.document_id + ' / ' + result.chunk_id); source.className = 'result-meta';
      card.append(heading, meter, text, source); $('similarity-results').append(card);
    }
    $('similarity-status').textContent = data.message || (data.results.length
      ? `Compared with stored chunks in ${data.elapsed_ms} ms. Higher scores indicate closer meaning.`
      : 'No chunks match this threshold. Lower the minimum score or add more content.');
    if (!data.results.length) $('similarity-results').append(node('p', data.message || 'No matching chunks.'));
  } catch (error) {
    if (version === queryRevision) $('similarity-status').textContent = error.message;
  } finally {
    queryBusy = false;
    if (queryPending) searchSimilarity();
  }
}
$('similarity-query').addEventListener('input', () => scheduleSimilarity());
$('top-k').addEventListener('input', () => scheduleSimilarity());
$('threshold').addEventListener('input', () => scheduleSimilarity());
$('search').onclick = () => scheduleSimilarity(true);

})();
