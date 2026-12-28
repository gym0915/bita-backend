// [INPUT]: 读取食记编辑页面、磁盘提示词、模型 Patch 响应和营养分析结果。
// [OUTPUT]: 将快照编为 F1/I1 短编号输入，解析并应用 v1.2.0 Patch ops 并展示结果。
// [POS]: 工作台食记对话修改页，使用服务端提示词。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
(() => {
  const el = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let controller = null, lastMessage = '';

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID().toUpperCase() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  }).toUpperCase());

  const round2 = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  const zeroNutrition = () => ({ protein_g: 0, fat_g: 0, carbs_g: 0, fiber_g: 0 });
  const cleanNutrition = (n = {}) => ({
    ...(typeof n.alcohol_g === 'number' && n.alcohol_g > 0 ? { alcohol_g: round2(n.alcohol_g) } : {}),
    protein_g: round2(n.protein_g),
    fat_g: round2(n.fat_g),
    carbs_g: round2(n.carbs_g),
    fiber_g: round2(n.fiber_g),
  });
  const scaleNutrition = (n, factor) => {
    if (!n || typeof factor !== 'number' || !Number.isFinite(factor)) return cleanNutrition(n || {});
    const scale = v => (typeof v === 'number' && Number.isFinite(v) ? round2(v * factor) : null);
    return {
      ...(typeof n.alcohol_g === 'number' && n.alcohol_g > 0 ? { alcohol_g: scale(n.alcohol_g) } : {}),
      protein_g: scale(n.protein_g),
      fat_g: scale(n.fat_g),
      carbs_g: scale(n.carbs_g),
      fiber_g: scale(n.fiber_g),
    };
  };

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
        emoji: food.emoji ?? null,
        quantity_text: qtyText,
        estimated_grams: food.serving_g ?? null,
        estimated_eaten_grams: food.serving_g ?? null,
        eaten: true,
        is_deleted: false,
        assumption: null,
        nutrition: cleanNutrition(n),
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
          nutrition: { protein_g: null, fat_g: null, carbs_g: null, fiber_g: null },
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
          emoji: srcFood?.emoji ?? null,
          quantity_text: '1份',
          estimated_grams: food.serving_g ?? null,
          estimated_eaten_grams: food.serving_g ?? null,
          eaten: true,
          is_deleted: false,
          assumption: food.assumption?.trim() || null,
          nutrition: cleanNutrition(n),
          ingredients: (food.ingredients || []).map((ing, idx) => {
            const analysis = analyses[idx];
            const src = srcIngs[idx];
            const retained = analysis?.estimated_retained_g ?? null;
            const an = analysis?.nutrition || {};
            return {
              id: src?.id || analysis?.ingredient_id || uuid(),
              name: ing.name || '未知食材',
              category: ing.category ?? null,
              role: src?.role || ing.role || 'main',
              emoji: src?.emoji ?? null,
              estimated_retained_grams: retained,
              estimated_eaten_grams: retained,
              eaten: true,
              is_deleted: false,
              nutrition: cleanNutrition(an),
              assumption: analysis?.assumption?.trim() || null,
            };
          }),
        };
      }),
    };
  };

  // 将完整快照压成 v1.2.0 短编号输入（F1/I1，无 id 与 is_deleted），同时返回编号索引。
  const buildPromptSnapshot = (snapshot) => {
    const foodRefs = new Map();
    const ingRefs = new Map();
    const foods = [];
    const compact = (item, ref) => {
      const nutrition = Object.fromEntries(Object.entries(cleanNutrition(item.nutrition)).filter(([, v]) => v != null));
      return {
        ref, name: item.name, estimated_eaten_grams: item.estimated_eaten_grams ?? null,
        ...(item.eaten === false ? {eaten: false} : {}),
        ...(Object.keys(nutrition).length ? {nutrition} : {}),
      };
    };
    for (const [foodIndex, food] of (snapshot.foods || []).entries()) {
      if (food.is_deleted) continue;
      const fRef = `F${foods.length + 1}`;
      foodRefs.set(fRef, foodIndex);
      const ingredients = [];
      for (const [ingIndex, ing] of (food.ingredients || []).entries()) {
        if (ing.is_deleted) continue;
        const iRef = `I${ingredients.length + 1}`;
        ingRefs.set(`${fRef}:${iRef}`, { foodIndex, ingIndex });
        ingredients.push({
          ...compact(ing, iRef), role: ing.role || 'main',
          ...(ing.category != null ? {category: ing.category} : {}),
          estimated_retained_grams: ing.estimated_retained_grams ?? null,
        });
      }
      foods.push({
        ...compact(food, fRef), ingredients, estimated_grams: food.estimated_grams ?? null,
        ...(food.quantity_text != null ? {quantity_text: food.quantity_text} : {}),
      });
    }
    return {
      promptSnapshot: { name: snapshot.name || '一餐', foods },
      foodRefs,
      ingRefs,
    };
  };

  const applyPatch = (baseSnapshot, patch, { foodRefs, ingRefs }) => {
    const next = structuredClone(baseSnapshot);
    if (!Array.isArray(next.foods)) next.foods = [];
    const changes = [];
    if (!Array.isArray(patch.ops)) throw new Error('缺少 ops 数组');
    const ops = patch.ops;
    const adjustParent = (food, ing, explicit, sign) => {
      if (explicit) {
        food.nutrition = cleanNutrition(explicit);
        return;
      }
      if (ing.eaten === false) return;
      const values = cleanNutrition(food.nutrition);
      for (const [key, delta] of Object.entries(cleanNutrition(ing.nutrition))) {
        const current = values[key] ?? (key === 'alcohol_g' ? 0 : null);
        if (delta != null && current != null) values[key] = Math.max(0, current + sign * delta);
      }
      food.nutrition = values;
    };
    const roleOf = ing => {
      if (!['main', 'supporting', 'seasoning'].includes(ing.role)) throw new Error('新增食材缺少有效角色');
      return ing.role;
    };

    const getFood = (ref) => {
      const idx = foodRefs.get(ref);
      if (idx == null || !next.foods[idx]) throw new Error(`无效的 food_ref：${ref}`);
      return next.foods[idx];
    };
    const getIngredient = (fRef, iRef) => {
      const hit = ingRefs.get(`${fRef}:${iRef}`);
      if (!hit || !next.foods[hit.foodIndex]?.ingredients?.[hit.ingIndex]) {
        throw new Error(`无效的 ingredient_ref：${fRef}/${iRef}`);
      }
      return { food: next.foods[hit.foodIndex], ing: next.foods[hit.foodIndex].ingredients[hit.ingIndex] };
    };

    if (ops.length && typeof patch.meal_name === 'string' && patch.meal_name.trim() && patch.meal_name.trim() !== next.name) {
      changes.push({ status: 'modify', display_text: `餐名改为「${patch.meal_name.trim()}」` });
      next.name = patch.meal_name.trim();
    }

    for (const op of ops) {
      if (op.op === 'scale_food') {
        const food = getFood(op.food_ref);
        const base = food.estimated_eaten_grams;
        if (!(base > 0)) throw new Error('当前摄入重为零或未知，无法缩放');
        const factor = op.target_eaten_grams != null ? op.target_eaten_grams / base : op.ratio;
        if (!Number.isFinite(factor) || factor < 0) throw new Error('缩放比例无效');
        const nextEaten = op.target_eaten_grams ?? base * factor;
        food.estimated_eaten_grams = nextEaten;
        food.nutrition = scaleNutrition(food.nutrition, factor);
        if (op.quantity_text !== undefined) food.quantity_text = op.quantity_text;
        if (op.reason != null) food.assumption = op.reason;
        for (const ing of food.ingredients || []) {
          if (ing.is_deleted || ing.eaten === false) continue;
          if (ing.estimated_eaten_grams != null) ing.estimated_eaten_grams *= factor;
          ing.nutrition = scaleNutrition(ing.nutrition, factor);
        }
        changes.push({
          status: 'modify',
          display_text: `${food.name}${typeof op.ratio === 'number' ? ` 按 ${Math.round(op.ratio * 100)}% 调整` : ''}${nextEaten != null ? `（≈${nextEaten}g）` : ''}`,
        });
      } else if (op.op === 'mark_uneaten') {
        if (op.ingredient_ref) {
          const { food, ing } = getIngredient(op.food_ref, op.ingredient_ref);
          adjustParent(food, ing, op.food_nutrition, -1);
          ing.eaten = false;
          ing.estimated_eaten_grams = 0;
          ing.nutrition = zeroNutrition();
          changes.push({ status: 'modify', display_text: `${ing.name}未食用` });
        } else {
          const food = getFood(op.food_ref);
          food.eaten = false;
          food.estimated_eaten_grams = 0;
          food.nutrition = zeroNutrition();
          for (const ing of food.ingredients || []) {
            if (ing.is_deleted) continue;
            ing.eaten = false;
            ing.estimated_eaten_grams = 0;
            ing.nutrition = zeroNutrition();
          }
          changes.push({ status: 'modify', display_text: `${food.name}未食用` });
        }
      } else if (op.op === 'delete_item') {
        if (op.ingredient_ref) {
          const { food, ing } = getIngredient(op.food_ref, op.ingredient_ref);
          ing.is_deleted = true;
          adjustParent(food, ing, op.food_nutrition, -1);
          changes.push({ status: 'delete', display_text: `移除${ing.name}` });
        } else {
          const food = getFood(op.food_ref);
          food.is_deleted = true;
          for (const ing of food.ingredients || []) ing.is_deleted = true;
          changes.push({ status: 'delete', display_text: `移除${food.name}` });
        }
      } else if (op.op === 'rename_item') {
        if (op.ingredient_ref) {
          const { ing } = getIngredient(op.food_ref, op.ingredient_ref);
          const prev = ing.name;
          ing.name = op.name;
          changes.push({ status: 'modify', display_text: `${prev} 改名为 ${op.name}` });
        } else {
          const food = getFood(op.food_ref);
          const prev = food.name;
          food.name = op.name;
          if (op.quantity_text !== undefined) food.quantity_text = op.quantity_text;
          changes.push({ status: 'modify', display_text: `${prev} 改名为 ${op.name}` });
        }
      } else if (op.op === 'update_item') {
        const target = op.ingredient_ref ? getIngredient(op.food_ref, op.ingredient_ref).ing : getFood(op.food_ref);
        if (op.eaten !== undefined) target.eaten = op.eaten;
        if (op.estimated_eaten_grams !== undefined) target.estimated_eaten_grams = op.estimated_eaten_grams;
        if (!op.ingredient_ref && op.quantity_text !== undefined) target.quantity_text = op.quantity_text;
        if (op.nutrition !== undefined) target.nutrition = cleanNutrition(op.nutrition);
        if (op.assumption !== undefined) target.assumption = op.assumption;
        if (target.eaten === false) {
          target.estimated_eaten_grams = 0;
          target.nutrition = zeroNutrition();
        }
        changes.push({
          status: 'modify',
          display_text: `更新${target.name}${target.estimated_eaten_grams != null ? `（≈${target.estimated_eaten_grams}g）` : ''}`,
        });
      } else if (op.op === 'add_food' && op.food) {
        const f = op.food;
        next.foods.push({
          id: uuid(),
          name: f.name || '未命名食物',
          emoji: f.emoji ?? null,
          quantity_text: f.quantity_text?.trim().endsWith(f.name) ? f.quantity_text.trim().slice(0, -f.name.length).trim() || null : f.quantity_text ?? null,
          estimated_grams: f.estimated_grams ?? null,
          estimated_eaten_grams: f.estimated_eaten_grams ?? null,
          eaten: f.eaten !== false,
          is_deleted: false,
          nutrition: cleanNutrition(f.nutrition),
          assumption: f.assumption ?? null,
          ingredients: (f.ingredients || []).map(ing => ({
            id: uuid(),
            name: ing.name || '未知食材',
            category: ing.category ?? null,
            role: roleOf(ing),
            emoji: ing.emoji ?? null,
            estimated_retained_grams: ing.estimated_retained_grams ?? null,
            estimated_eaten_grams: ing.estimated_eaten_grams ?? null,
            eaten: ing.eaten !== false,
            is_deleted: false,
            nutrition: cleanNutrition(ing.nutrition),
            assumption: ing.assumption ?? null,
          })),
        });
        changes.push({ status: 'add', display_text: `新增${(f.quantity_text || '') + (f.name || '')}` });
      } else if (op.op === 'add_ingredient' && op.ingredient) {
        const food = getFood(op.food_ref);
        const ing = op.ingredient;
        if (!Array.isArray(food.ingredients)) food.ingredients = [];
        food.ingredients.push({
          id: uuid(),
          name: ing.name || '未知食材',
          category: ing.category ?? null,
          role: roleOf(ing),
          emoji: ing.emoji ?? null,
          estimated_retained_grams: ing.estimated_retained_grams ?? null,
          estimated_eaten_grams: ing.estimated_eaten_grams ?? null,
          eaten: ing.eaten !== false,
          is_deleted: false,
          nutrition: cleanNutrition(ing.nutrition),
          assumption: ing.assumption ?? null,
        });
        adjustParent(food, ing, op.food_nutrition, 1);
        changes.push({
          status: 'add',
          display_text: `新增${ing.name}${ing.estimated_eaten_grams != null ? `${ing.estimated_eaten_grams}g` : ''}`,
        });
      }
    }

    const hasMutation = changes.length > 0;
    return {
      snapshot: hasMutation ? next : null,
      changes,
      unresolved: Array.isArray(patch.unresolved) ? patch.unresolved.filter(Boolean) : [],
      rawPatch: patch,
    };
  };

  const renderEditResult = (res) => {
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
          <div class="mu sm" style="margin-top:4px">能量 ${window.mealEnergy(n, f.estimated_eaten_grams) ?? '—'} kcal · 蛋白 ${n.protein_g ?? '—'} g · 脂肪 ${n.fat_g ?? '—'} g · 碳水 ${n.carbs_g ?? '—'} g · 纤维 ${n.fiber_g ?? '—'} g</div>
          <div style="margin-top:6px">${ings}</div>
        </article>`;
      }).join('');
    }
    el('edit-result').innerHTML = `
      <div class="box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <b>变更结果${res.snapshot?.name ? ` · ${esc(res.snapshot.name)}` : ''}</b>
          ${res.snapshot ? '<button type="button" class="ghost" id="edit-apply-next">应用为当前快照（继续修改）</button>' : ''}
        </div>
        <div style="margin-top:8px">${changesHtml}</div>
        ${unresolvedHtml}
      </div>
      ${foodsHtml}
      <details style="margin-top:12px"><summary>查看模型 Patch JSON</summary><pre>${esc(JSON.stringify(res.rawPatch || res, null, 2))}</pre></details>
      ${res.snapshot ? `<details style="margin-top:8px"><summary>查看合并后快照 JSON</summary><pre>${esc(JSON.stringify(res.snapshot, null, 2))}</pre></details>` : ''}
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
    const isPatchPrompt = promptTpl.includes('"ops"') || promptTpl.includes('food_ref');
    const built = isPatchPrompt ? buildPromptSnapshot(snapObj) : null;
    const snapshotJson = isPatchPrompt
      ? JSON.stringify(built.promptSnapshot)
      : JSON.stringify(snapObj, (key, value) => key === 'energy_kcal' ? undefined : value);
    const values = {snapshot: snapshotJson, message: JSON.stringify(msg), follow_up: JSON.stringify(followObj)};
    const prompt = promptTpl.replace(/{{(snapshot|message|follow_up)}}/g, (_, key) => values[key]);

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
      const view = built ? applyPatch(snapObj, parsed, built) : parsed;
      renderEditResult(view);
      setStatus('变更完成');
    } catch (err) {
      setStatus(err.name === 'AbortError' ? '已停止' : ('变更失败：' + err.message), err.name !== 'AbortError');
    } finally {
      controller = null; el('edit-go').disabled = false; el('edit-stop').hidden = true;
    }
  };

  (async () => {
    try {
      const res = await fetch('/prompts/food-edit-prompt-v1.2.0.md');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      el('edit-prompt').value = await res.text();
    } catch (error) { setStatus('提示词加载失败：' + error.message + '。请通过本地服务打开页面。', true); }
  })();
})();
