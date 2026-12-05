// READ-ONLY: finds the "Operating system" workspace and prints its files, conversations and messages.
const fs = require('fs');
const path = require('path');
const mongoose = require(path.join(process.env.FE, 'node_modules', 'mongoose'));
const env = fs.readFileSync('D:/Accion-Project/team4c/.env', 'utf8');
const m = env.match(/^\s*MONGODB_URI\s*=\s*(.*)$/m);
let uri = m[1].trim().replace(/^["']|["']$/g, '');
(async () => {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;
  const wss = await db.collection('workspaces').find({ name: /operating/i }).toArray();
  for (const ws of wss) {
    console.log('WORKSPACE', String(ws._id), JSON.stringify(ws.name), 'created', ws.createdAt);
    const files = await db.collection('files').find({ workspaceId: ws._id }).toArray();
    for (const f of files) console.log('  FILE', String(f._id), f.type, f.status, JSON.stringify(f.originalName), 'ingestionId', f.ingestionId);
    const convs = await db.collection('conversations').find({ workspaceId: ws._id }).sort({ createdAt: 1 }).toArray();
    for (const c of convs) {
      console.log('  CONV', String(c._id), JSON.stringify(c.title), 'scope', JSON.stringify(c.sourceScopeDocumentIds), 'rag', c.ragSessionId);
      const msgs = await db.collection('messages').find({ conversationId: c._id }).sort({ createdAt: 1 }).toArray();
      for (const x of msgs) console.log('    MSG', x.createdAt.toISOString(), x.role, JSON.stringify(x.content), 'cites', JSON.stringify(x.citations || []));
    }
  }
  await mongoose.disconnect();
})().catch(e => { console.error('ERR', e.name, e.message.replace(/mongodb(\+srv)?:\/\/\S+/g, '<uri>')); process.exit(1); });
