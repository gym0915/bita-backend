// [INPUT]: 读取图片分析页面、磁盘提示词和浏览器版本。
// [OUTPUT]: 提供图片分析、提示词版本选择和结果展示。
// [POS]: 工作台图片分析页，默认使用服务端内置提示词。
// [PROTOCOL]: Update this header on change, then check AGENTS.md
window.mealEnergy = (n, grams) => {
  const label = n.label_per_100g;
  if (label && grams != null) return Math.round(label.value * grams / (label.unit === 'kJ' ? 4.184 : 1)) / 100;
  if ([n.protein_g, n.carbs_g, n.fat_g].some(v => v == null) || n.alcohol_g === null) return null;
  return Math.round((4 * (n.protein_g + n.carbs_g) + 9 * n.fat_g + 7 * (n.alcohol_g ?? 0)) * 100) / 100;
};
(() => {
  const el = id => document.getElementById(id);
  const storageKey = 'image_analysis_prompts_v39';
  const selectedKey = 'image_analysis_selected_v312';
  let versions = [], selected = 'builtin', image = '', controller = null;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const status = text => { el('ip-status').textContent = text; };
  const save = () => { localStorage.setItem(storageKey, JSON.stringify(versions.filter(v => v.id !== 'builtin'))); localStorage.setItem(selectedKey, selected); };
  const showVersion = () => {
    const v = versions.find(x => x.id === selected) || versions[0];
    el('ip-sel').innerHTML = versions.map(x => `<option value="${escape(x.id)}"${x.id === v.id ? ' selected' : ''}>${escape(x.name)}</option>`).join('');
    el('ip-text').value = v.text; el('ip-name').value = v.id === 'builtin' ? '' : v.name;
  };
  window.setBuiltinImagePrompt = text => { const builtin = versions.find(v => v.id === 'builtin'); if (builtin) builtin.text = text; if (selected === 'builtin' && builtin) showVersion(); };
  const newVersion = () => {
    const text = el('ip-text').value.trim(); if (!text) { status('提示词不能为空'); return; }
    const v = {id: 'v' + Date.now() + Math.random().toString(36).slice(2), name: el('ip-name').value.trim() || '新版本 ' + new Date().toLocaleString(), text};
    versions.push(v); selected = v.id; save(); showVersion(); status('已保存新版本');
  };
  document.querySelectorAll('#main-tabs button').forEach(button => button.addEventListener('click', () => {
    const tab = button.dataset.main;
    document.querySelectorAll('#main-tabs button').forEach(b => { const active = b === button; b.classList.toggle('on', active); b.setAttribute('aria-selected', active); });
    el('recipe-panel').hidden = tab !== 'recipe'; el('recipe-work').hidden = tab !== 'recipe';
    el('image-panel').hidden = tab !== 'image'; el('nutrition-panel').hidden = tab !== 'nutrition';
    if (el('edit-panel')) el('edit-panel').hidden = tab !== 'edit';
    if (el('modules-panel')) el('modules-panel').hidden = tab !== 'modules';
    el('settings-panel').hidden = tab !== 'settings';
  }));
  el('ip-sel').onchange = e => { selected = e.target.value; save(); showVersion(); status(''); };
  el('ip-new').onclick = newVersion;
  el('ip-save').onclick = () => { const v = versions.find(x => x.id === selected); if (v.id === 'builtin') return newVersion(); if (!el('ip-text').value.trim()) return status('提示词不能为空'); v.text = el('ip-text').value; v.name = el('ip-name').value.trim() || v.name; save(); showVersion(); status('已保存'); };
  el('ip-delete').onclick = () => { if (selected === 'builtin') return status('内置版本不能删除'); versions = versions.filter(v => v.id !== selected); selected = 'builtin'; save(); showVersion(); status('已删除'); };
  el('ip-import').onclick = () => el('ip-file').click();
  el('ip-file').onchange = async e => { const file = e.target.files[0]; if (!file) return; el('ip-text').value = await file.text(); el('ip-name').value = file.name.replace(/\.[^.]+$/, ''); status('已导入，请保存版本'); e.target.value = ''; };
  el('image-file').onchange = e => { const file = e.target.files[0]; image = ''; el('image-preview-wrap').hidden = true; if (!file) return; if (!['image/jpeg','image/png','image/gif','image/webp'].includes(file.type) || file.size > 32 * 1024 * 1024) { el('image-status').textContent = '请选择不超过 32 MiB 的 JPEG、PNG、GIF 或 WebP 图片'; e.target.value = ''; return; } const reader = new FileReader(); reader.onload = () => { image = reader.result; el('image-preview').src = image; el('image-preview-wrap').hidden = false; el('image-status').textContent = ''; }; reader.onerror = () => { el('image-status').textContent = '图片读取失败'; }; reader.readAsDataURL(file); };
  // 与 v1.2.0 提示词中的分类、角色、单位和烹饪方式字典保持一致。
  const labels = {"units":{"g":"克","kg":"千克","jin":"斤","liang":"两","ml":"毫升","l":"升","tsp":"茶匙","tbsp":"汤匙","shao":"勺","ge":"个","ke":"颗","li":"粒","zhi":"只","gen":"根","ban":"瓣","pian":"片","duo":"朵","tiao":"条","kuai":"块","ba":"把","sheet":"张","bulb":"头","plant":"棵","segment":"段","chuan":"串","drop":"滴","pinch":"撮","bowl":"碗","dish":"碟","plate":"盘","cup":"杯","basin":"盆","pot":"锅","bottle":"瓶","box":"盒","pack":"包","bag":"袋","can":"罐","portion":"份","pile":"堆","other":"其他","large":"大","small":"小","thick":"厚","flat":"平"},"ingredients":{"grains_tubers":"谷物薯类","legumes_soy":"豆类及豆制品","vegetables":"蔬菜","mushrooms_algae":"菌菇藻类","fruits":"水果","nuts_seeds":"坚果种子","red_meat":"红肉","poultry":"禽肉","seafood":"水产海鲜","eggs":"蛋类","dairy":"乳制品","oils_fats":"油脂","sugars_sweeteners":"糖与甜味料","seasonings_spices":"调味品与香料","tea_coffee_cocoa":"茶咖啡可可","alcohol":"酒类","water":"水","other":"其他"},"foods":{"water":"水","supplements":"保健品","dairy":"乳制品","beverages":"饮品","sauces_seasonings":"酱料与调味","basics":"基础制作","fruits":"水果","baking_desserts":"烘焙与甜点","noodles_dough":"面食与面点","grains_tubers":"米饭与谷薯物","soups":"汤羹","snacks":"小吃与零食","red_meat":"肉类","poultry":"禽类","seafood":"海鲜与水产","eggs":"蛋类","legumes_soy":"豆类与豆制品","vegetables":"蔬菜","other":"其他"},"methods":{"deep_fry":"炸","saute":"炒","pan_fry":"煎","flash_fry":"爆","steam":"蒸","boil":"煮","stew":"炖","braise":"烧","master_stock":"卤","hot_pot_dip":"涮","simmer_covered":"焖","thick_stew":"烩","blanch":"焯","long_simmer":"熬","griddle":"烙","roast":"烤","smoke":"熏","cold_mix":"凉拌","raw":"生食","pickle_cure":"腌渍","ferment":"发酵","chill_set":"冷藏定型","blend_brew":"搅打调制","other":"其他"}};
  const label = (group, code) => code == null || code === "" ? "—" : (Object.hasOwn(labels[group], code) ? labels[group][code] : String(code));
  const quantity = q => {
    if (q == null || q === "") return "—";
    if (typeof q !== "object") return String(q);
    const size = q.size == null || q.size === "" ? "" : label("units", q.size);
    return `${q.value ?? "—"}${size}${label("units", q.unit)}`;
  };
  const value = (v, suffix = '') => v == null || v === '' ? '—' : escape(v) + suffix;
  function render(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.foods)) throw new Error('返回的 JSON 缺少 foods 数组');
    const cards = result.foods.map(food => {
      const nutrition = food.nutrition || {};
      const nutrients = [['能量',window.mealEnergy(nutrition,food.serving_g),' kcal'],['碳水',nutrition.carbs_g,' g'],['蛋白质',nutrition.protein_g,' g'],['脂肪',nutrition.fat_g,' g'],['膳食纤维',nutrition.fiber_g,' g']];
      return `<article class="box" style="margin-top:12px"><h2>${value(food.name)}</h2><div class="mu sm">${value(label("foods", food.category))} · ${value(quantity(food.quantity))} · ${value(food.serving_g,' g')}</div><h3>营养估算</h3><div class="ing">${nutrients.map(([label,n,unit]) => `<div class="it"><span>${label}</span><b>${value(n,unit)}</b></div>`).join('')}</div><h3>食材</h3><div>${Array.isArray(food.ingredients) && food.ingredients.length ? food.ingredients.map(i => `<span class="chip">${value(i.name)}${i.role ? `（${escape(i.role)}）` : ''} · ${value(label("ingredients", i.category))}${i.estimated_grams != null ? ` · ≈${escape(i.estimated_grams)}g` : ''}</span>`).join('') : '<span class="mu">未识别到食材</span>'}</div><h3>烹饪方式</h3><div><span class="chip">${value(label("methods", food.cooking_method))}</span></div></article>`;
    }).join('');
    el('image-result').innerHTML = `<div class="box"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><span class="chip">${result.edible === true ? '可食用' : result.edible === false ? '未分析出食物' : '状态未知'}</span>${result.foods.length ? '<button type="button" class="ghost" id="image-to-edit">变更此食记（去对话修改）</button>' : ''}</div><h2>${value(result.name)}</h2><p>${value(result.summary)}</p><div class="mu sm">识别到 ${result.foods.length} 项食物</div></div>${cards}<details style="margin-top:12px"><summary>查看原始 JSON</summary><pre>${escape(JSON.stringify(result,null,2))}</pre></details>`;
    if (el('image-to-edit') && window.openMealEditWithSnapshot && window.buildSnapshotFromImageResult) {
      el('image-to-edit').onclick = () => window.openMealEditWithSnapshot(window.buildSnapshotFromImageResult(result), '图片与食物分析');
    }
  }
  el('image-stop').onclick = () => controller?.abort();
  el('image-go').onclick = async () => {
    const c = cfg(), prompt = el('ip-text').value.trim();
    if (!image) { el('image-status').textContent = '请先选择图片'; return; }
    if (!prompt) { el('image-status').textContent = '提示词尚未加载'; return; }
    if (!c.key) { el('image-status').textContent = '请先在设置中填写 API Key'; return; }
    controller = new AbortController(); el('image-go').disabled = true; el('image-stop').hidden = false; el('image-status').textContent = '正在分析图片…'; el('image-result').innerHTML = '';
    try {
      const body = { model:c.model, messages:[{role:'system',content:prompt},{role:'user',content:[{type:'text',text:'请按提示词分析这张图片，只输出 JSON。'},{type:'image_url',image_url:{url:image}}]}], response_format:{type:'json_object'}, thinking:{type:c.think?'enabled':'disabled'}, max_tokens:c.maxTokens };
      if (c.think) body.reasoning_effort = ['low','high'].includes(c.effort) ? c.effort : 'high';
      else body.temperature = c.temperature;
      const response = await fetch(c.base.replace(/\/+$/, '') + '/chat/completions', {method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + c.key},body:JSON.stringify(body),signal:controller.signal});
      const data = await response.json(); if (!response.ok) throw new Error(data.error?.message || '接口返回 ' + response.status);
      const content = data.choices?.[0]?.message?.content; if (!content) throw new Error('模型没有返回内容');
      try { render(JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, '').trim())); } catch (error) { el('image-result').innerHTML = `<details open><summary>模型原文</summary><pre>${escape(content)}</pre></details>`; throw error; }
      el('image-status').textContent = data.choices?.[0]?.finish_reason === 'length' ? '输出可能被截断，请检查原始 JSON' : '分析完成';
    } catch (error) { el('image-status').textContent = error.name === 'AbortError' ? '已停止' : '分析失败：' + error.message; }
    finally { controller = null; el('image-go').disabled = false; el('image-stop').hidden = true; }
  };
  (async () => {
    try { const response = await fetch('/prompts/food-image-nutrition-prompt-v1.3.2.md'); if (!response.ok) throw new Error('HTTP ' + response.status); const text = await response.text(); let saved = []; try { saved = JSON.parse(localStorage.getItem(storageKey) || '[]'); if (!Array.isArray(saved)) saved = []; } catch (_) {} versions = [{id:'builtin',name:'v1.3.1（内置）',text}, ...saved.filter(v => v && v.id && typeof v.text === 'string')]; selected = 'builtin'; if (!versions.some(v => v.id === selected)) selected = 'builtin'; showVersion(); }
    catch (error) { el('ip-status').textContent = '提示词加载失败：' + error.message + '。请通过本地服务打开页面。'; el('image-go').disabled = true; }
  })();
})();
