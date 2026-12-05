import json, sys
for fn in sys.argv[1:]:
    for line in open(fn, encoding='utf-8'):
        if not line.startswith('{"label"'): continue
        r = json.loads(line)
        print('=' * 90)
        print(f"{r['label']} | {r['query']!r} | hist={len(r['history_turns'])} | cfg={r.get('retrieval_config_sent', 'DOC')}")
        print(f"  followup={r['is_followup']} rq={r['retrieval_query']!r}")
        print(f"  bm25_hits={len(r['bm25_top'])} sem_top_cos={[x['cos'] for x in r['semantic_top'][:5]]}")
        print(f"  selected={[(x['t'], x['id'][-12:]) for x in r['selected']]}")
        p = r['prepared']
        print(f"  context={r['context_count']} included={p and p['included']} omitted={p and p['omitted']} times={p and p['included_times']}")
        raw = (r['model_raw'] or '').replace('\n', ' ')
        print(f"  model_raw: {raw[:330]}")
        print(f"  checks={r.get('checks')}")
        f = r['final']
        print(f"  FINAL grounded={f['grounded']} n_cites={len(f['citations'])} answer={f['answer'][:160]!r}")
