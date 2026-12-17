// [INPUT]: 读取食记编辑页面、磁盘提示词和模型响应。
// [OUTPUT]: 提供食记快照导入、对话修改和结果展示。
// [POS]: 工作台食记对话修改页，使用服务端提示词。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
(() => {
  const el = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let controller = null, lastResult = null, lastMessage = '';

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID().toUpperCase() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  }).toUpperCase());

  const setStatus = (text, isErr = false) => {
    const s = el('edit-status');
    if (!s) return;
    s.textContent = text;
    s.className = isErr ? 'no sm' : 'mu sm';
  };

  const switchToEditTab = () => {
    const btn = document.querySelector('#main-tabs button[data-main="edit"]');
    if (btn) btn.click();
  };

  window.openMealEditWithSnapshot = (snapshot, sourceLabel) => {
    if (!el('edit-snapshot')) return;
    el('edit-snapshot').value = JSON.stringify(snapshot, null, 2);
    el('edit-followup').value = 'null';
    el('edit-result').innerHTML = '';
    setStatus(`已从「${sourceLabel}」导入食记快照，请输入变更说明后运行`);
    switchToEditTab();
  };

  window.buildSnapshotFromImageResult = (result) => ({
    name: result.name || '一餐',
    summary: result.summary || '',
    foods: (result.foods || []).map(food => {
      const q = food.quantity;
      const qtyText = q && typeof q === 'object' ? `${q.value ?? ''}${q.size === 'large' ? '大' : q.size === 'small' ? '小' : ''}${q.unit ?? ''}` : (q ? String(q) : null);
      const n = food.nutrition || {};
      return {
        id: uuid(),
        name: food.name || '未命名食物',
        category: food.category ?? null,
        emoji: food.emoji ?? null,
        quantity_text: qtyText,
        estimated_grams: food.serving_g ?? null,
        estimated_eaten_grams: food.serving_g ?? null,
        eaten: true,
        is_deleted: false,
        assumption: null,
        nutrition: {
          energy_kcal: n.energy_kcal ?? null,
          protein_g: n.protein_g ?? null,
          fat_g: n.fat_g ?? null,
          carbs_g: n.carbs_g ?? null,
          fiber_g: n.fiber_g ?? null,
        },
        ingredients: (food.ingredients || []).map(ing => ({
          id: uuid(),
          name: ing.name || '未知食材',
          category: ing.category ?? null,
          role: ing.role || 'main',
          emoji: ing.emoji ?? null,
          estimated_retained_grams: ing.estimated_grams ?? null,
          estimated_eaten_grams: ing.estimated_grams ?? null,
          eaten: true,
          is_deleted: false,
          nutrition: { energy_kcal: null, protein_g: null, fat_g: null, carbs_g: null, fiber_g: null },
          assumption: ing.estimated_grams == null ? null : '图片识别估算',
        })),
      };
    }),
  });

  window.buildSnapshotFromNutritionResult = (result, inputSnapshot) => {
    const srcFood = inputSnapshot?.foods?.[0];
    const srcIngs = Array.isArray(srcFood?.ingredients) ? srcFood.ingredients : [];
    return {
      name: result.name || srcFood?.name || '食谱成品',
      summary: result.summary || '',
      foods: (result.foods || []).map(food => {
        const n = food.nutrition || {};
        const analyses = Array.isArray(food.ingredient_analysis) ? food.ingredient_analysis : [];
        return {
          id: uuid(),
          name: food.name || '食谱成品',
          category: food.category ?? null,
          emoji: srcFood?.emoji ?? null,
          quantity_text: '1份',
          estimated_grams: food.serving_g ?? null,
          estimated_eaten_grams: food.serving_g ?? null,
          eaten: true,
          is_deleted: false,
          assumption: null,
          nutrition: {
            energy_kcal: n.energy_kcal ?? null,
            protein_g: n.protein_g ?? null,
            fat_g: n.fat_g ?? null,
            carbs_g: n.carbs_g ?? null,
            fiber_g: n.fiber_g ?? null,
          },
          ingredients: (food.ingredients || []).map((ing, idx) => {
            const analysis = analyses[idx];
            const src = srcIngs.find(x => x.id === analysis?.ingredient_id) || srcIngs[idx];
            const amounts = Array.isArray(analysis?.amounts) ? analysis.amounts : [];
            const knownGrams = amounts.map(a => a.estimated_retained_grams ?? a.estimated_retained_g).filter(v => typeof v === 'number');
            const retained = amounts.length && knownGrams.length === amounts.length ? knownGrams.reduce((a, b) => a + b, 0) : null;
            const an = analysis?.nutrition || {};
            return {
              id: analysis?.ingredient_id || src?.id || uuid(),
              name: ing.name || '未知食材',
              category: ing.category ?? null,
              role: src?.role || ing.role || 'main',
              emoji: src?.emoji ?? null,
              estimated_retained_grams: retained,
              estimated_eaten_grams: retained,
              eaten: true,
              is_deleted: false,
              nutrition: {
                energy_kcal: an.energy_kcal ?? null,
                protein_g: an.protein_g ?? null,
                fat_g: an.fat_g ?? null,
                carbs_g: an.carbs_g ?? null,
                fiber_g: an.fiber_g ?? null,
              },
              assumption: analysis?.nutrition_basis?.explanation ?? null,
            };
          }),
        };
      }),
    };
  };

  const renderEditResult = (res) => {
    lastResult = res;
    const changesHtml = (res.changes || []).length
      ? res.changes.map(c => `<span class="chip${c.status === 'delete' ? ' warn' : c.status === 'add' ? ' rv' : ''}">[${esc(c.status)}] ${esc(c.display_text)}</span>`).join('')
      : '<span class="mu sm">无变更记录</span>';
    const unresolvedHtml = (res.unresolved || []).length
      ? `<div style="margin-top:8px">${res.unresolved.map(u => `<span class="chip warn">追问/提示：${esc(u)}</span>`).join('')}</div>`
      : '';
    let foodsHtml = '';
    if (res.snapshot && Array.isArray(res.snapshot.foods)) {
      foodsHtml = res.snapshot.foods.filter(f => !f.is_deleted).map(f => {
        const n = f.nutrition || {};
        const ings = (f.ingredients || []).filter(i => !i.is_deleted).map(i =>
          `<span class="chip${!i.eaten ? ' warn' : ''}">${esc(i.emoji || '')} ${esc(i.name)}${i.role ? `（${esc(i.role)}）` : ''} · ${i.eaten ? (i.estimated_eaten_grams != null ? `≈${i.estimated_eaten_grams}g` : '未知') : '未吃'}</span>`
        ).join('') || '<span class="mu sm">无食材</span>';
        return `<article class="box" style="margin-top:10px;padding:14px">
          <div><b>${esc(f.emoji || '')} ${esc((f.quantity_text || '') + f.name)}</b> ${!f.eaten ? '<span class="chip warn">未食用</span>' : ''}</div>
          <div class="mu sm" style="margin-top:4px">能量 ${n.energy_kcal ?? '—'} kcal · 蛋白 ${n.protein_g ?? '—'} g · 脂肪 ${n.fat_g ?? '—'} g · 碳水 ${n.carbs_g ?? '—'} g · 纤维 ${n.fiber_g ?? '—'} g</div>
          <div style="margin-top:6px">${ings}</div>
        </article>`;
      }).join('');
    }
    el('edit-result').innerHTML = `
      <div class="box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <b>变更结果</b>
          ${res.snapshot ? '<button type="button" class="ghost" id="edit-apply-next">应用为当前快照（继续修改）</button>' : ''}
        </div>
        <p style="margin:8px 0">${esc(res.summary || '')}</p>
        ${res.snapshot?.summary ? `<div class="mu sm">新总结：${esc(res.snapshot.summary)}</div>` : ''}
        <div style="margin-top:8px">${changesHtml}</div>
        ${unresolvedHtml}
      </div>
      ${foodsHtml}
      <details style="margin-top:12px"><summary>查看原始 JSON</summary><pre>${esc(JSON.stringify(res, null, 2))}</pre></details>
    `;
    if (el('edit-apply-next')) {
      el('edit-apply-next').onclick = () => {
        el('edit-snapshot').value = JSON.stringify(res.snapshot, null, 2);
        el('edit-followup').value = (res.unresolved && res.unresolved[0])
          ? JSON.stringify({ previousMessage: lastMessage, question: res.unresolved[0] })
          : 'null';
        el('edit-message').value = '';
        setStatus('已将变更后的快照应用为当前快照，可继续下一轮修改');
      };
    }
  };

  if (el('edit-stop')) el('edit-stop').onclick = () => controller?.abort();
  if (el('edit-go')) el('edit-go').onclick = async () => {
    const promptTpl = el('edit-prompt').value.trim();
    const msg = el('edit-message').value.trim();
    if (!promptTpl) return setStatus('提示词为空，请先加载或合并提示词', true);
    if (!msg) return setStatus('请输入修改说明（如“洋葱没吃”）', true);
    let snapObj, followObj = null;
    try { snapObj = JSON.parse(el('edit-snapshot').value); } catch (e) { return setStatus('当前食记快照 JSON 格式无效：' + e.message, true); }
    try { const f = el('edit-followup').value.trim(); followObj = f ? JSON.parse(f) : null; } catch (e) { return setStatus('追问上下文 JSON 格式无效：' + e.message, true); }
    const c = cfg();
    if (!c.key) return setStatus('请先在设置中填写 API Key', true);

    lastMessage = msg;
    const prompt = promptTpl
      .replace('{{snapshot}}', JSON.stringify(snapObj))
      .replace('{{message}}', JSON.stringify(msg))
      .replace('{{follow_up}}', JSON.stringify(followObj));

    controller = new AbortController();
    el('edit-go').disabled = true; el('edit-stop').hidden = false;
    el('edit-result').innerHTML = '';
    setStatus('正在执行食记变更…');
    try {
      const body = {
        model: c.model,
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: '请按要求返回 JSON。' },
        ],
        response_format: { type: 'json_object' },
        thinking: { type: c.think ? 'enabled' : 'disabled' },
        max_tokens: c.maxTokens,
      };
      if (c.think) body.reasoning_effort = ['low', 'high'].includes(c.effort) ? c.effort : 'high';
      else body.temperature = c.temperature;
      const response = await fetch(c.base.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.key },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || ('HTTP ' + response.status));
      const content = data.choices?.[0]?.message?.content;
      if (!content) throw new Error('模型未返回内容');
      const parsed = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
      renderEditResult(parsed);
      setStatus('变更完成');
    } catch (err) {
      setStatus(err.name === 'AbortError' ? '已停止' : ('变更失败：' + err.message), err.name !== 'AbortError');
    } finally {
      controller = null; el('edit-go').disabled = false; el('edit-stop').hidden = true;
    }
  };

  (async () => {
    try {
      const res = await fetch('/prompts/food-edit-prompt-v1.0.2.md');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      el('edit-prompt').value = await res.text();
    } catch (error) { setStatus('提示词加载失败：' + error.message + '。请通过本地服务打开页面。', true); }
  })();
})();
