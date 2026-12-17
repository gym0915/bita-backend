// [INPUT]: 读取模块与提示词 API 和工作台页面。
// [OUTPUT]: 提供模块编辑、版本维护和提示词合并预览。
// [POS]: 工作台公共模块页，连接本地服务与各运行页。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
(() => {
  const el = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let modules = [], prompts = [], activeFile = null;

  const setStatus = (text, isErr = false) => {
    const s = el('mod-status');
    if (!s) return;
    s.textContent = text;
    s.className = isErr ? 'no sm' : 'mu sm';
  };

  const syncRunnerPrompts = (items) => {
    for (const p of items) {
      if (p.key === 'recipe') {
        if (window.setBuiltinRecipePrompt) window.setBuiltinRecipePrompt(p.content);
        else if (el('ptxt')) el('ptxt').value = p.content;
      }
      if (p.key === 'image' && window.setBuiltinImagePrompt) window.setBuiltinImagePrompt(p.content);
      if (p.key === 'nutrition' && el('nutrition-prompt')) el('nutrition-prompt').value = p.content;
      if (p.key === 'edit' && el('edit-prompt')) el('edit-prompt').value = p.content;
    }
  };

  const renderModuleList = () => {
    const list = el('mod-list');
    if (!list) return;
    list.innerHTML = modules.map(m => {
      const on = m.filename === activeFile;
      const usedBy = prompts.filter(p => p.refs.some(r => m.block_ids.includes(r.id))).map(p => p.name).join('、') || '未引用';
      const ids = (m.block_ids || []).map(id => `<code>{{${id === 'emoji_rules' ? 'module' : 'dict'}:${esc(id)}}}</code>`).join(' ');
      return `<button type="button" class="ghost" data-mod="${esc(m.filename)}" style="text-align:left;padding:10px 12px;border:1px solid ${on ? 'var(--fg)' : 'var(--bd)'};background:${on ? 'var(--hl)' : 'var(--cd)'};color:var(--fg);width:100%">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${esc(m.filename)}</b>
          <span class="chip" style="margin:0">${esc(m.version)}</span>
        </div>
        <div class="mu sm" style="margin-top:4px">${esc(m.title)} · ${m.chars} 字</div>
        <div class="sm" style="margin-top:4px;opacity:.8">${ids}</div><div class="mu sm">用于：${esc(usedBy)}</div>
      </button>`;
    }).join('');
    list.querySelectorAll('button[data-mod]').forEach(btn => {
      btn.onclick = () => selectModule(btn.dataset.mod);
    });
  };

  const selectModule = (filename) => {
    const mod = modules.find(m => m.filename === filename) || modules[0];
    if (!mod) return;
    activeFile = mod.filename;
    el('mod-title').textContent = `${mod.filename}（${mod.version}）`;
    el('mod-meta').textContent = `注入块：${(mod.block_ids || []).join(', ')} · ${mod.chars} 字符`;
    el('mod-editor').value = mod.content;
    el('mod-version').value = mod.version === '未标版本' ? '' : mod.version;
    renderModuleList();
  };

  const renderPromptCards = () => {
    const wrap = el('mod-prompts');
    if (!wrap) return;
    wrap.innerHTML = prompts.map(p => {
      const refs = (p.refs || []).map(r => `<span class="chip">${esc(r.id)} ${esc(r.version)}</span>`).join('') || '<span class="mu sm">无外部字典引用</span>';
      const syncBadge = p.in_sync === false
        ? '<span class="chip warn">待合并</span>'
        : '<span class="chip rv">已同步</span>';
      return `<div class="box" style="margin-top:10px;padding:14px">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap">
          <div><b>${esc(p.name)}</b> <span class="fn">${esc(p.out)}</span> ${syncBadge}</div>
          <div style="display:flex;gap:8px;align-items:center">
            <span class="mu sm">${p.lines} 行 · ${p.chars} 字符</span>
            <button type="button" class="ghost" data-merge="${esc(p.key)}">合并预览</button><button type="button" class="ghost" data-save-prompt="${esc(p.key)}">保存到磁盘</button>
          </div>
        </div>
        <div style="margin-top:6px">${refs}</div>
        <details style="margin-top:8px;margin-bottom:0"><summary>查看合并后的提示词内容（${p.lines} 行 · ${p.chars} 字符）</summary><pre style="max-height:320px;margin-top:6px">${esc(p.content)}</pre></details>
      </div>`;
    }).join('');
    wrap.querySelectorAll('button[data-merge]').forEach(btn => {
      btn.onclick = () => mergePrompts(btn.dataset.merge);
    });
    wrap.querySelectorAll('button[data-save-prompt]').forEach(btn => {
      btn.onclick = () => mergePrompts(btn.dataset.savePrompt, true);
    });
  };

  const loadAll = async (syncRunners = false) => {
    try {
      const [mRes, pRes] = await Promise.all([fetch('/api/modules'), fetch('/api/prompts')]);
      if (!mRes.ok || !pRes.ok) throw new Error('请通过 python3 start_local.py 启动本地服务');
      const mData = await mRes.json(), pData = await pRes.json();
      modules = mData.modules || [];
      prompts = pData.prompts || [];
      renderModuleList();
      if (modules.length) selectModule(activeFile || modules[0].filename);
      renderPromptCards();
      if (syncRunners) syncRunnerPrompts(prompts);
    } catch (err) {
      setStatus('加载公共模块失败：' + err.message + '。请打开 http://127.0.0.1:8788/ 并确认服务正在运行。', true);
    }
  };

  const saveModule = async () => {
    if (!activeFile) return;
    setStatus('正在保存模块…');
    try {
      const version = el('mod-version').value.trim();
      if (!/^v\d+(?:\.\d+)*$/.test(version)) throw new Error('版本号格式应为 v1.0');
      let content = el('mod-editor').value;
      if (/^(>\s*)?(?:字典|模块)版本：.*$/m.test(content)) content = content.replace(/^((?:>\s*)?(?:字典|模块)版本：).*$/m, '$1' + version);
      else content = content.replace(/^(#[^\n]*\n)/, '$1\n> 模块版本：' + version + '\n');
      const res = await fetch('/api/modules/save', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({filename: activeFile, content}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      await loadAll(false);
      setStatus(`已保存 ${activeFile}（${data.module?.version || ''}），点击“合并”即可同步到主提示词`);
    } catch (err) {
      setStatus('保存失败：' + err.message, true);
    }
  };

  const mergePrompts = async (target = 'all', save = false) => {
    setStatus(target === 'all' ? '正在合并全部 4 个提示词…' : `正在合并 ${target}…`);
    try {
      const res = await fetch('/api/prompts/merge', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({target, save}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      if (save) { syncRunnerPrompts(data.results || []); await loadAll(false); }
      else {
        for (const result of data.results || []) {
          const item = prompts.find(p => p.key === result.key);
          if (item) Object.assign(item, result);
        }
        renderPromptCards();
        for (const button of el('mod-prompts').querySelectorAll('button[data-merge]')) {
          if (target === 'all' || button.dataset.merge === target) button.closest('.box').querySelector('details').open = true;
        }
      }
      const summary = (data.results || []).map(r => `${r.name}(${r.chars}字)`).join(' · ');
      setStatus((save ? '已保存到磁盘：' : '已生成合并预览：') + summary);
    } catch (err) {
      setStatus('合并失败：' + err.message, true);
    }
  };

  if (el('mod-save')) el('mod-save').onclick = saveModule;
  if (el('mod-merge-all')) el('mod-merge-all').onclick = () => mergePrompts('all');
  if (el('mod-reload')) el('mod-reload').onclick = () => loadAll(true);

  // 初始化时加载模块列表，并将最新的磁盘渲染版提示词同步到 3 个运行页
  loadAll(true);
})();
