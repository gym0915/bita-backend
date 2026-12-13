/**
 * [INPUT]: 使用 node:test 和食谱 v1 内容契约。
 * [OUTPUT]: 验证必填键、字段值、步骤唯一性及引用完整性。
 * [POS]: 覆盖 iOS 解码依赖的食谱结构。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type RecipeContent, recipeContentSchema } from './recipe.js'

const recipe = {
  id: '',
  name: '清蒸鱼',
  servings: { stated: null, estimated_people: 2 },
  ingredients: [
    {
      name: '鲈鱼',
      category: 'seafood',
      role: 'main',
      emoji: '🐟',
      is_estimated: false,
      substitutes: [],
      uses: [{ at: '处理鱼', quantity_value: 1, quantity_modifier: null, unit: '条', anchor: '鲈鱼' }],
    },
  ],
  preparation: [{ step: '处理鱼', details: '洗净鲈鱼', highlights: ['鲈鱼'], timers: [], tips: [] }],
  steps: [
    {
      order: 1,
      step: '蒸鱼',
      details: '用蒸锅蒸 8 分钟',
      highlights: [],
      timers: [{ label: '蒸鱼', seconds: 480, text: '8 分钟' }],
      tips: [],
    },
  ],
  tips: [],
  review: [{ step: '处理鱼', type: '补漏', note: '补充清洗步骤' }],
  time: {
    stated: null,
    prep_active_minutes: 2,
    prep_wait_minutes: 0,
    steps_active_minutes: 0,
    steps_wait_minutes: 8,
    basis: '部分估算',
  },
  equipment: [{ name: '蒸锅', required: true, substitute: null, uses: [{ at: '蒸鱼', anchor: '蒸锅' }] }],
  tools: [{ name: '刀', uses: [{ at: '处理鱼', anchor: null }] }],
  cuisine_tags: ['粤菜'],
  category: 'seafood',
  emoji: '🐟',
  season: [],
  cooking_methods: ['steam'],
  difficulty: '简单',
  flavor: { taste: '鲜', mouthfeel: null },
} satisfies RecipeContent

test('食谱 v1 样本保留全部内容和显式空值', () => {
  assert.deepEqual(recipeContentSchema.parse(JSON.parse(JSON.stringify(recipe))), recipe)
})

test('允许省略 review，缺少 id 时使用空字符串', () => {
  const { id, review, ...input } = recipe
  assert.equal(recipeContentSchema.parse(input).id, '')
  assert.equal(recipeContentSchema.parse(input).review, undefined)
})

const invalidInputs: [string, unknown, (string | number)[]][] = [
  [
    '缺少 quantity_modifier',
    {
      ...recipe,
      ingredients: [
        {
          ...recipe.ingredients[0],
          uses: [{ ...recipe.ingredients[0].uses[0], quantity_modifier: undefined }],
        },
      ],
    },
    ['ingredients', 0, 'uses', 0, 'quantity_modifier'],
  ],
  [
    '准备步骤缺少 highlights',
    {
      ...recipe,
      preparation: [{ ...recipe.preparation[0], highlights: undefined }],
    },
    ['preparation', 0, 'highlights'],
  ],
  [
    '烹饪步骤缺少 highlights',
    {
      ...recipe,
      steps: [{ ...recipe.steps[0], highlights: undefined }],
    },
    ['steps', 0, 'highlights'],
  ],
  [
    '器具缺少 uses',
    {
      ...recipe,
      equipment: [{ ...recipe.equipment[0], uses: undefined }],
    },
    ['equipment', 0, 'uses'],
  ],
  [
    '工具缺少 uses',
    {
      ...recipe,
      tools: [{ ...recipe.tools[0], uses: undefined }],
    },
    ['tools', 0, 'uses'],
  ],
  ['食谱分类非法', { ...recipe, category: 'fish' }, ['category']],
  ['份量类型错误', { ...recipe, servings: { stated: null, estimated_people: '2' } }, ['servings', 'estimated_people']],
  [
    '用量无限大',
    {
      ...recipe,
      ingredients: [
        {
          ...recipe.ingredients[0],
          uses: [{ ...recipe.ingredients[0].uses[0], quantity_value: Infinity }],
        },
      ],
    },
    ['ingredients', 0, 'uses', 0, 'quantity_value'],
  ],
  ['烹饪步骤为空', { ...recipe, steps: [] }, ['steps']],
  [
    '准备和烹饪步骤重名',
    {
      ...recipe,
      steps: [{ ...recipe.steps[0], step: recipe.preparation[0].step }],
    },
    ['steps', 0, 'step'],
  ],
  [
    '烹饪步骤重名',
    {
      ...recipe,
      steps: [...recipe.steps, { ...recipe.steps[0], order: 2 }],
    },
    ['steps', 1, 'step'],
  ],
  [
    '审查类型非法',
    {
      ...recipe,
      review: [{ ...recipe.review[0], type: '其他' }],
    },
    ['review', 0, 'type'],
  ],
  [
    '审查引用不存在的步骤',
    {
      ...recipe,
      review: [{ ...recipe.review[0], step: '不存在的步骤' }],
    },
    ['review', 0, 'step'],
  ],
]

for (const section of ['ingredients', 'equipment', 'tools'] as const) {
  const item = recipe[section][0]
  invalidInputs.push([
    `${section} 引用不存在的步骤`,
    { ...recipe, [section]: [{ ...item, uses: [{ ...item.uses[0], at: '不存在的步骤' }] }] },
    [section, 0, 'uses', 0, 'at'],
  ])
}

for (const [description, input, path] of invalidInputs) {
  test(`拒绝食谱 v1 样本：${description}`, () => {
    const result = recipeContentSchema.safeParse(input)
    assert.equal(result.success, false)
    assert.ok(result.error.issues.some((issue) => JSON.stringify(issue.path) === JSON.stringify(path)))
  })
}
