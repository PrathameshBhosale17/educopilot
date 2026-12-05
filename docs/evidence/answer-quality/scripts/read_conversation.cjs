// READ-ONLY, narrowly scoped: exports ONE conversation (the one investigated) as sanitized JSON.
// Output fields: conversation title and source scope; per message: time, role, text, citations.
// Never output: user ids, emails, the RAG session id (redacted), connection details.
// The MongoDB URI is read from the original team4c .env at runtime and never printed.
// Usage (from integration/team4c):  FE="$PWD" node <path>/read_conversation.cjs > live_conversation_turns.json
const fs = require('fs');
const path = require('path');
const mongoose = require(path.join(process.env.FE, 'node_modules', 'mongoose'));
const CONVERSATION_ID = '6affd4a74dc8f8d860b8bd01';
const env = fs.readFileSync('D:/Accion-Project/team4c/.env', 'utf8');
const uri = env.match(/^\s*MONGODB_URI\s*=\s*(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
(async () => {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;
  const id = new mongoose.Types.ObjectId(CONVERSATION_ID);
  const conv = await db.collection('conversations').findOne({ _id: id });
  const files = await db.collection('files').find({ workspaceId: conv.workspaceId }, { projection: { originalName: 1, type: 1, status: 1 } }).toArray();
  const msgs = await db.collection('messages').find({ conversationId: id }).sort({ createdAt: 1 }).toArray();
  const out = {
    exported_at: new Date().toISOString(),
    note: 'Read-only export. ragSessionId redacted; no user identifiers included. sourceScopeDocumentIds is the CURRENT persisted value (history of scope changes is not stored).',
    workspace_id: String(conv.workspaceId),
    workspace_files: files.map(f => ({ file_id: String(f._id), type: f.type, status: f.status, source: f.originalName })),
    conversation: { id: CONVERSATION_ID, title: conv.title, sourceScopeDocumentIds: conv.sourceScopeDocumentIds, ragSessionId: '<redacted>' },
    messages: msgs.map(m => ({ created_at: m.createdAt.toISOString(), role: m.role, content: m.content,
      citations: (m.citations || []).map(c => ({ fileId: c.fileId, type: c.type, timestampSeconds: c.timestampSeconds ?? null, pageNumber: c.pageNumber ?? null })) })),
  };
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
  await mongoose.disconnect();
})().catch(e => { console.error('ERR', e.name, String(e.message).replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>')); process.exit(1); });
