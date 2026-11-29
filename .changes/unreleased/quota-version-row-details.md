---
category: Changed
---

- **Quota versions rows expand to their published numbers.** Each version row on the
  operator's quota-versions screen is now a toggle: activating it renders one details row
  beneath it stating the level weights (quick / standard / deep), the RP per credit and one
  monthly ceiling per catalogue plan, with a null ceiling spelled as unlimited rather than
  printing `null`, and a plan the version does not cover spelled as not covered by this
  version — the two no longer collapse into one reading. Re-activating closes the row and
  activating another version's toggle moves it. The table previously showed only the ordinal,
  interval and state — the numbers a version publishes were only visible pre-filled in the
  create form.

<!-- CN -->
- **额度版本行现在可以展开查看已发布的数值。** 运营端额度版本页面上每个版本行现在是一个切换
  按钮：激活后在该行下方渲染一个详情行，列出级别权重（快速 / 标准 / 深度）、每额度 RP，以及
  每个套餐的月度上限，空值上限以"无上限"呈现而不是打印 `null`，版本未覆盖的套餐则以
  "此版本不覆盖"呈现——两者不再混为一读。再次激活即收起，激活另一个版本的切换则移动
  详情行。此前表格只显示序号、区间与状态——版本实际发布的数值只能在创建表单的预填值中
  看到。
