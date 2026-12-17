// [INPUT]: 读取营养分析页面、磁盘提示词和模型响应。
// [OUTPUT]: 提供食谱营养分析、结果与历史展示。
// [POS]: 工作台食谱营养分析页，使用服务端提示词。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
(() => {
  const el = id => document.getElementById(id);
  let controller = null;
  const status = text => { el('nutrition-status').textContent = text; };
  const historyKey = 'recipe_nutrition_history_v1';
  const readHistory = () => {
    try { const value = JSON.parse(localStorage.getItem(historyKey) || '[]'); return Array.isArray(value) ? value : []; }
    catch (_) { return []; }
  };
  const duration = ms => { const seconds = Math.round(ms / 1000); return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); };
  const showHistory = () => {
    const history = readHistory(), succeeded = history.filter(item => item.state === '成功');
    el('nutrition-history-summary').textContent = history.length
      ? `共 ${history.length} 次，成功 ${succeeded.length} 次` + (succeeded.length ? `，平均用时 ${duration(succeeded.reduce((sum, item) => sum + item.elapsed, 0) / succeeded.length)}` : '')
      : '暂无记录';
    const container = el('nutrition-history'); container.replaceChildren();
    if (!history.length) return;
    const table = document.createElement('table'), head = document.createElement('thead'), row = document.createElement('tr');
    for (const title of ['时间', '提示词', '模型', '思考', '状态', '总用时', '输入 tokens', '输出 tokens', '总 tokens', '思考 tokens', '缓存命中 tokens', '失败原因']) {
      const th = document.createElement('th'); th.textContent = title; row.append(th);
    }
    head.append(row); table.append(head);
    const body = document.createElement('tbody');
    for (const item of history) {
      const tr = document.createElement('tr');
      const reason = item.reason || (item.state === '失败' ? (item.tokens === 8192 ? '未记录；输出达到原上限 8192 tokens' : '未记录') : '—');
      for (const value of [new Date(item.timestamp).toLocaleString(), item.prompt, item.model, item.think, item.state, duration(item.elapsed),
        item.inputTokens ?? '—', item.tokens ?? '—', item.totalTokens ?? '—', item.reasoningTokens ?? '—', item.cachedTokens ?? '—', reason]) {
        const td = document.createElement('td'); td.textContent = value; tr.append(td);
      }
      body.append(tr);
    }
    table.append(body); container.append(table);
  };
  const recordHistory = item => {
    try { localStorage.setItem(historyKey, JSON.stringify([item, ...readHistory()].slice(0, 20))); showHistory(); }
    catch (_) { /* 本地记录失败不影响分析结果。 */ }
  };
  el('nutrition-history-clear').onclick = () => { try { localStorage.removeItem(historyKey); showHistory(); } catch (_) {} };
  showHistory();
  const ingredientEmoji = {
    grains_tubers:'🌾', legumes_soy:'🫘', vegetables:'🥬', mushrooms_algae:'🍄', fruits:'🥝',
    nuts_seeds:'🥜', red_meat:'🥩', poultry:'🍗', seafood:'🐟', eggs:'🥚', dairy:'🥛',
    oils_fats:'🧀', sugars_sweeteners:'🍯', seasonings_spices:'🧂', tea_coffee_cocoa:'☕',
    alcohol:'🍷', water:'💧', other:'📦',
    '谷薯类':'🌾', '豆类':'🫘', '蔬菜':'🥬', '菌菇藻类':'🍄', '水果':'🥝', '坚果类':'🥜',
    '肉类':'🥩', '水产类':'🐟', '蛋类':'🥚', '乳制品':'🥛', '油脂类':'🧀', '调味品':'🧂',
    '饮品类':'🥤', '其他':'📦'
  };
  function calculateTotals(food, inputIngredients) {
    if (!Array.isArray(food.ingredient_analysis) || food.ingredient_analysis.length !== inputIngredients.length) throw new Error('食材分析明细不完整');
    const fields = ['energy_kcal', 'carbs_g', 'protein_g', 'fat_g', 'fiber_g'];
    const totals = Object.fromEntries(fields.map(field => [field, 0]));
    const seen = new Set(); let retained = 0, weightKnown = true;
    const nonnegative = value => value === null || (Number.isInteger(value) && value >= 0);
    for (const item of food.ingredient_analysis) {
      const ingredient = inputIngredients.find(input => input.id === item.ingredient_id);
      if (!ingredient || seen.has(item.ingredient_id)) throw new Error('食材标识不匹配');
      seen.add(item.ingredient_id);
      const expected = Array.isArray(ingredient.amounts) ? ingredient.amounts : [];
      if (!Array.isArray(item.amounts) || item.amounts.length !== expected.length) throw new Error('投入量分析明细不完整');
      if (!expected.length) weightKnown = false;
      const amountIDs = new Set();
      for (const amount of item.amounts) {
        if (!expected.some(input => input.id && input.id === amount.amount_id) || amountIDs.has(amount.amount_id)) throw new Error('投入量标识不匹配');
        amountIDs.add(amount.amount_id);
        if (!nonnegative(amount.estimated_input_g) || !nonnegative(amount.estimated_retained_g)) throw new Error('重量明细无效');
        if (amount.estimated_retained_g === null) weightKnown = false; else retained += amount.estimated_retained_g;
      }
      if (!item.nutrition) throw new Error('缺少食材营养明细');
      for (const field of fields) {
        const value = item.nutrition[field];
        if (!nonnegative(value)) throw new Error('食材营养明细无效');
        if (value === null) totals[field] = null; else if (totals[field] !== null) totals[field] += value;
      }
    }
    if (!inputIngredients.length) { weightKnown = false; for (const field of fields) totals[field] = null; }
    if (food.weight_adjustment_g !== null && !Number.isInteger(food.weight_adjustment_g)) throw new Error('整体重量调整无效');
    const weight = weightKnown && food.weight_adjustment_g !== null ? retained + food.weight_adjustment_g : null;
    if (weight !== null && weight < 0) throw new Error('成品重量无效');
    food.serving_g = weight; food.nutrition = totals;
  }

  el('nutrition-stop').onclick = () => controller?.abort();
  el('nutrition-go').onclick = async () => {
    let snapshot;
    try {
      snapshot = JSON.parse(el('nutrition-input').value);
      if (!snapshot || !Array.isArray(snapshot.foods) || snapshot.foods.length !== 1 || snapshot.foods[0]?.sourceKind !== 'recipe') {
        throw new Error('请输入包含一个食谱食物的快照');
      }
      const ingredients = snapshot.foods[0].ingredients;
      if (!Array.isArray(ingredients) || ingredients.some(item => !item.id || !Array.isArray(item.amounts) || item.amounts.some(amount => !amount.id))) {
        throw new Error('V0.7 需要每个食材及每次投入的 id，请从更新后的食记快照重新复制');
      }
      delete snapshot.foods[0].recipeEstimatedPeople;
      delete snapshot.foods[0].recipeServingsText;
    } catch (error) { status('输入无效：' + error.message); return; }
    const c = cfg(), prompt = el('nutrition-prompt').value.trim();
    if (!c.key) { status('请先在设置中填写 API Key'); return; }
    if (!prompt) { status('请先加载提示词'); return; }
    controller = new AbortController();
    el('nutrition-go').disabled = true; el('nutrition-stop').hidden = false;
    el('nutrition-result').replaceChildren(); status('正在分析整道菜…');
    el('nutrition-live').hidden = false; el('nutrition-live').open = true;
    el('nutrition-thinking').textContent = ''; el('nutrition-output').textContent = '';
    el('nutrition-live-status').textContent = '　等待响应';
    const startedAt = performance.now(), timestamp = Date.now();
    let runState = '失败', tokens = null, inputTokens = null, totalTokens = null, reasoningTokens = null, cachedTokens = null;
    let failureReason = '', finishReason = '', content = '', reasoning = '';
    try {
      const body = {
        model: c.model,
        messages: [
          {role: 'system', content: prompt.replace('{{meal_snapshot}}', '（见用户消息）')},
          {role: 'user', content: JSON.stringify(snapshot)}
        ],
        response_format: {type: 'json_object'}, stream: true, stream_options: {include_usage: true},
        thinking: {type: c.think ? 'enabled' : 'disabled'}, max_tokens: c.maxTokens
      };
      if (c.think) body.reasoning_effort = ['low', 'high'].includes(c.effort) ? c.effort : 'high';
      else body.temperature = c.temperature;
      const response = await fetch(c.base.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + c.key},
        body: JSON.stringify(body), signal: controller.signal
      });
      if (!response.ok) {
        let message = ''; try { message = (await response.json()).error?.message || ''; } catch (_) {}
        throw new Error('接口返回 ' + response.status + (message ? '：' + message : ''));
      }
      if (!response.body) throw new Error('接口没有返回数据流');
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '', receivedDone = false;
      const processLine = line => {
        line = line.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { receivedDone = true; return; }
        let event;
        try { event = JSON.parse(payload); } catch (_) { throw new Error('数据流中包含无法解析的内容'); }
        if (event.error) throw new Error(event.error.message || '接口返回错误');
        const choice = event.choices?.[0];
        if (choice?.delta?.reasoning_content) {
          reasoning += choice.delta.reasoning_content;
          el('nutrition-thinking').textContent = reasoning;
          status('思考中…');
        }
        if (choice?.delta?.content) {
          content += choice.delta.content;
          el('nutrition-output').textContent = content;
          status('正文输出中…');
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (event.usage) {
          tokens = event.usage.completion_tokens ?? tokens;
          inputTokens = event.usage.prompt_tokens ?? inputTokens;
          totalTokens = event.usage.total_tokens ?? totalTokens;
          reasoningTokens = event.usage.completion_tokens_details?.reasoning_tokens ?? reasoningTokens;
          cachedTokens = event.usage.prompt_cache_hit_tokens ?? event.usage.prompt_tokens_details?.cached_tokens ?? cachedTokens;
        }
        el('nutrition-live-status').textContent = `　思考 ${reasoning.length} 字 · 正文 ${content.length} 字`;
      };
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) { processLine(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processLine(buffer);
      if (finishReason === 'length') throw new Error(`输出达到上限 ${c.maxTokens} tokens，结果被截断`);
      if (!receivedDone && !finishReason) throw new Error('数据流意外中断，结果可能不完整');
      if (finishReason && finishReason !== 'stop') throw new Error('模型结束原因：' + finishReason);
      if (!content) throw new Error('模型没有返回正文' + (tokens != null ? `（输出 ${tokens} tokens）` : ''));
      let result;
      try { result = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); }
      catch (_) { throw new Error('模型正文不是有效 JSON，请查看实时输出'); }
      if (!Array.isArray(result.foods) || result.foods.length !== 1) throw new Error('结果缺少食物数据');
      const food = result.foods[0];
      const inputIngredients = Array.isArray(snapshot.foods[0].ingredients) ? snapshot.foods[0].ingredients : [];
      calculateTotals(food, inputIngredients);
      const nutrition = food.nutrition;
      const card = document.createElement('article'); card.className = 'box';
      const heading = document.createElement('h2');
      const units = {portion:'份', bowl:'碗', dish:'碟', plate:'盘', cup:'杯', pot:'锅', basin:'盆', ge:'个', ke:'颗', li:'粒', zhi:'只', gen:'根', ban:'瓣', pian:'片', duo:'朵', tiao:'条', kuai:'块', ba:'把', sheet:'张', bulb:'头', plant:'棵', segment:'段', chuan:'串', bottle:'瓶', box:'盒', pack:'包', bag:'袋', can:'罐', pile:'堆'};
      const quantity = food.quantity;
      const size = quantity?.size === 'large' ? '大' : quantity?.size === 'small' ? '小' : '';
      const amount = quantity && quantity.value != null && quantity.unit ? `${quantity.value}${size}${units[quantity.unit] || quantity.unit}` : '';
      heading.textContent = (result.name || food.name || '营养分析') + (amount ? ` · ${amount}` : ''); card.append(heading);
      const summary = document.createElement('p'); summary.textContent = result.summary || ''; card.append(summary);
      const values = document.createElement('div'); values.className = 'ing';
      for (const [label, value, unit] of [['能量',nutrition.energy_kcal,' kcal'],['碳水',nutrition.carbs_g,' g'],['蛋白质',nutrition.protein_g,' g'],['脂肪',nutrition.fat_g,' g'],['膳食纤维',nutrition.fiber_g,' g'],['成品重量',food.serving_g,' g']]) {
        const row = document.createElement('div'); row.className = 'it';
        const title = document.createElement('span'); title.textContent = label;
        const number = document.createElement('b'); number.textContent = value == null ? '未知' : value + unit;
        row.append(title, number); values.append(row);
      }
      card.append(values);
      const ingredientTitle = document.createElement('h3'); ingredientTitle.textContent = '食材';
      const ingredients = document.createElement('div');
      if (!inputIngredients.length) {
        const empty = document.createElement('span'); empty.className = 'mu'; empty.textContent = '暂无食材'; ingredients.append(empty);
      }
      for (const ingredient of inputIngredients) {
        const item = document.createElement('span'); item.className = 'chip';
        const amounts = Array.isArray(ingredient.amounts) ? ingredient.amounts : [];
        const quantities = amounts.map(amount => {
          const value = amount.value == null ? '数量未知' : String(amount.value);
          return value + (amount.modifier || '') + (amount.unit || '');
        });
        item.textContent = `${ingredientEmoji[ingredient.category] || '📦'} ${ingredient.name || '未知食材'} · ${quantities.length ? quantities.join('、') : '用量未知'}`;
        ingredients.append(item);
      }
      card.append(ingredientTitle, ingredients);
      const retainedTitle = document.createElement('h3'); retainedTitle.textContent = '营养计算依据（估算）';
      const retainedIngredients = document.createElement('div');
      for (const ingredient of inputIngredients) {
        const analysis = food.ingredient_analysis.find(item => item.ingredient_id === ingredient.id);
        const basis = analysis?.nutrition_basis;
        const weight = typeof basis?.weight_g === 'number' && Number.isFinite(basis.weight_g) && basis.weight_g >= 0 ? basis.weight_g + ' g' : '未知';
        const state = typeof basis?.food_state === 'string' && basis.food_state.trim() ? `（${basis.food_state.trim()}）` : '';
        const item = document.createElement('span'); item.className = 'chip';
        item.textContent = `${ingredientEmoji[ingredient.category] || '📦'} ${ingredient.name || '未知食材'} · ${weight}${state}`;
        retainedIngredients.append(item);
      }
      if (!inputIngredients.length) {
        const empty = document.createElement('span'); empty.className = 'mu'; empty.textContent = '暂无食材'; retainedIngredients.append(empty);
      }
      card.append(retainedTitle, retainedIngredients);
      const editBtn = document.createElement('button');
      editBtn.type = 'button'; editBtn.className = 'ghost'; editBtn.style.marginTop = '12px';
      editBtn.textContent = '变更此食记（去对话修改）';
      editBtn.onclick = () => {
        if (window.openMealEditWithSnapshot && window.buildSnapshotFromNutritionResult) {
          window.openMealEditWithSnapshot(window.buildSnapshotFromNutritionResult(result, snapshot), '食谱营养分析');
        }
      };
      card.append(editBtn);
      el('nutrition-result').append(card);
      const breakdown = document.createElement('details'); breakdown.style.marginTop = '12px';
      const breakdownTitle = document.createElement('summary'); breakdownTitle.textContent = '查看食材估算明细'; breakdown.append(breakdownTitle);
      const lines = document.createElement('pre');
      lines.textContent = (food.ingredient_analysis || []).map(item => {
        const ingredient = inputIngredients.find(input => input.id === item.ingredient_id);
        const amounts = (item.amounts || []).map(amount => {
          const original = ingredient?.amounts?.find(input => input.id === amount.amount_id);
          const originalText = original ? `${original.value ?? '未知'}${original.modifier || ''}${original.unit || ''}` : '未匹配的投入';
          return `  ${originalText} → 投入 ${amount.estimated_input_g ?? '未知'} g，保留 ${amount.estimated_retained_g ?? '未知'} g；${amount.assumption || '无说明'}`;
        });
        const n = item.nutrition || {}, basis = item.nutrition_basis || {}, reference = basis.reference_per_100g || {};
        return [`${ingredient?.name || '未匹配的食材'}`, ...amounts,
          `  营养计算依据：${basis.weight_g ?? '未知'} g · ${basis.food_state || '状态未知'}`,
          `  每 100 g 参考（模型估计）：能量 ${reference.energy_kcal ?? '未知'} kcal · 碳水 ${reference.carbs_g ?? '未知'} g · 蛋白质 ${reference.protein_g ?? '未知'} g · 脂肪 ${reference.fat_g ?? '未知'} g · 膳食纤维 ${reference.fiber_g ?? '未知'} g`,
          `  计算说明：${basis.explanation || '无说明'}`,
          `  估算结果：能量 ${n.energy_kcal ?? '未知'} kcal · 碳水 ${n.carbs_g ?? '未知'} g · 蛋白质 ${n.protein_g ?? '未知'} g · 脂肪 ${n.fat_g ?? '未知'} g · 膳食纤维 ${n.fiber_g ?? '未知'} g`].join('\n');
      }).join('\n\n') || '没有返回逐项明细';
      lines.textContent += `\n\n整体重量调整：${food.weight_adjustment_g ?? '未知'} g；${food.weight_adjustment_reason || '无说明'}`;
      breakdown.append(lines); el('nutrition-result').append(breakdown);
      const details = document.createElement('details'); details.style.marginTop = '12px';
      const label = document.createElement('summary'); label.textContent = '查看结果 JSON';
      const pre = document.createElement('pre'); pre.textContent = JSON.stringify(result, null, 2);
      details.append(label, pre); el('nutrition-result').append(details);
      status('分析完成');
      runState = '成功';
    } catch (error) { runState = error.name === 'AbortError' ? '已停止' : '失败'; failureReason = error.name === 'AbortError' ? '用户停止' : (error.message || '未知错误'); status(error.name === 'AbortError' ? '已停止' : '分析失败：' + failureReason); }
    finally {
      recordHistory({timestamp, elapsed: Math.round(performance.now() - startedAt), state: runState,
        prompt: prompt === window.nutritionBuiltinPrompt ? 'v1.0.2' : 'v1.0.2（已编辑）',
        model: c.model, think: c.think ? '开 · ' + (['low', 'high'].includes(c.effort) ? c.effort : 'high') : '关',
        tokens, inputTokens, totalTokens, reasoningTokens, cachedTokens, reason: failureReason});
      controller = null; el('nutrition-go').disabled = false; el('nutrition-stop').hidden = true;
    }
  };
  (async () => {
    try {
      const response = await fetch('/prompts/recipe-data-nutrition-prompt-v1.0.2.md');
      if (!response.ok) throw new Error('HTTP ' + response.status);
      el('nutrition-prompt').value = await response.text();
      window.nutritionBuiltinPrompt = el('nutrition-prompt').value.trim();
    } catch (error) { status('提示词加载失败：' + error.message + '。请通过本地服务打开页面。'); }
  })();
})();
