// UI bug hunt VM-2223: every screen of the web UI on the seeded master (scripts/seed-ui.mjs), as {name, path}. The ids
// of runs, tasks, nodes, pipelines and inbox items come from the API, so the list works on any seeded data dir.
const S = (name, path) => ({ name, path });

export async function pages(call) {
  const get = async (path) => (await call('GET', path)).body;
  const items = (r) => (Array.isArray(r) ? r : (r?.items ?? []));
  const out = [
    S('dashboard', '/'), S('needs-me', '/needs-me'), S('inbox', '/inbox'), S('inbox-answered', '/inbox?status=answered'),
    S('inbox-archive', '/inbox?status=archive'), S('projects', '/projects'), S('projects-new', '/projects?new=1'),
    S('projects-new-workshop', '/projects?new=workshop'), S('projects-archived', '/projects?status=archived'),
    S('controller', '/controller'), S('controller-unknown-chat', '/controller?chat=nope'), S('activity', '/activity'),
    S('jobs', '/activity/jobs'), S('history', '/activity/history'), S('history-config', '/activity/history?entity=config'),
    S('history-task', '/activity/history?entity=task&project=shop'), S('nodes', '/nodes'), S('nodes-add', '/nodes/new'),
    S('pipelines', '/pipelines'), S('pipelines-new', '/pipelines/_new'), S('usage', '/usage'),
    S('usage-30d-model', '/usage?range=30d&metric=tokens&by=model'), S('usage-task', '/usage?range=24h&by=task'),
    S('usage-account', '/usage?by=account'), S('usage-project', '/usage?project=shop'), S('glossary', '/glossary'),
    S('more', '/more'), S('search', '/search'), S('search-hit', '/search?q=checkout'), S('search-empty', '/search?q=zzzz-none'),
    S('search-cyr', '/search?q=%D0%BB%D1%96%D1%87%D0%B8%D0%BB%D1%8C%D0%BD%D0%B8%D0%BA'), S('share', '/share?title=Hello&text=A%20shared%20note&url=https://example.com'),
    S('not-found', '/no-such-page'), S('project-not-found', '/projects/no-such-project/board'),
  ];
  for (const t of ['git', 'registry', 'notifications', 'ai', 'trackers', 'deploy', 'secrets', 'mcp']) out.push(S(`int-${t}`, `/integrations/${t}`));
  out.push(S('int-ai-logins', '/integrations/ai?view=logins'));
  for (const s of ['general', 'security', 'permissions', 'tools', 'automations', 'skills', 'prompts', 'rules', 'templates', 'notifications', 'preview', 'secrets', 'tokens', 'updates', 'diagnostics', 'about', 'nope'])
    out.push(S(`set-${s}`, `/settings?section=${s}`));
  out.push(S('set-advanced', '/settings?advanced=1'), S('set-tools-projects', '/settings/tools?view=projects'), S('set-tools-nix', '/settings/tools?view=nix'));
  for (const slug of ['shop', 'sync-music'])
    for (const t of ['controller', 'board', 'board?view=list', 'board?view=lanes', 'board?view=milestones', 'runs', 'workbench', 'workbench/terminal', 'workbench/containers', 'memory', 'automation', 'inbox', 'chats', 'settings'])
      out.push(S(`${slug}-${t.replace(/[^a-z]+/g, '-')}`, `/projects/${slug}/${t}`));
  for (const s of ['general', 'integrations', 'mcp', 'skills', 'prompts', 'rules', 'tools', 'registry', 'repos', 'secrets', 'permissions', 'danger'])
    out.push(S(`pset-${s}`, `/projects/shop/settings?section=${s}`));
  out.push(S('pset-advanced', '/projects/shop/settings?advanced=1'), S('shop-new-task', '/projects/shop/board?new=1'));
  for (const t of ['', '/runbooks', '/settings', '/chats', '/runs', '/memory', '/workbench']) out.push(S(`workshop${t.replace('/', '-')}`, `/projects/tcl-tv-cleanup${t}`));
  for (const t of ['board', 'memory', 'controller']) out.push(S(`long-${t}`, `/projects/kvartyrna-bukhhalteriia/${t}`));
  for (const n of items(await get('/nodes'))) out.push(S(`node-${n.name}`, `/nodes/${n.name}`));
  for (const slug of ['shop', 'sync-music', 'tcl-tv-cleanup']) {
    const runs = items(await get(`/runs?project=${slug}&limit=100`));
    const seen = new Set();
    for (const r of runs) {
      const k = `${r.mode}-${r.status}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(S(`run-${slug}-${k}`, `/projects/${slug}/runs/${r.id}`));
    }
    const tasks = items(await get(`/projects/${slug}/tasks?limit=100`));
    const st = new Set();
    for (const t of tasks) {
      if (st.has(t.status)) continue;
      st.add(t.status);
      out.push(S(`task-${slug}-${t.status}`, `/projects/${slug}/tasks/${t.key}`), S(`drawer-${slug}-${t.status}`, `/projects/${slug}/board?task=${t.key}`));
    }
  }
  const kinds = new Set();
  for (const i of items(await get('/inbox?limit=100'))) {
    if (kinds.has(i.kind ?? i.type)) continue;
    kinds.add(i.kind ?? i.type);
    out.push(S(`inbox-item-${i.kind ?? i.type}`, `/inbox?item=${i.id}`));
  }
  for (const p of items(await get('/pipelines'))) out.push(S(`pipeline-${p.name}`, `/pipelines/${p.name}`), S(`pipeline-${p.name}-runs`, `/pipelines/${p.name}/runs`));
  return out;
}
