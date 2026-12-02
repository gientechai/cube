/**
 * measureFilter（行级指标过滤）节点判定与展平工具。
 *
 * 供 BaseQuery（filter 分类 / 半累加桶过滤裁剪）与 semiAdditive 能力
 * （collectReferencedSemiAdditiveMeasures 剥离）共用，避免多处各写一套判定。
 */

/**
 * 判断 filter 叶子节点是否为 `measureFilter`（行级 WHERE 展开，不聚合目标 measure）。
 * 兼容实例化前后的两种形态：raw `{operator}` 与 BaseFilter `{camelizeOperator}`。
 *
 * @param {*} filter
 * @returns {boolean}
 */
export function isMeasureFilterLeaf(filter) {
  return Boolean(
    filter && (
      filter.camelizeOperator === 'measureFilter'
      || filter.operator === 'measureFilter'
      || filter.operator === 'measure_filter'
    )
  );
}

/**
 * 判断 filter 节点（含 and/or 组）是否整体为 `measureFilter` 形态：
 * 叶子是 measureFilter，或组内所有叶子均为 measureFilter。
 * 这类过滤仅展开为行级 WHERE，不参与各桶的成员/join cube 收集。
 *
 * @param {*} filter
 * @returns {boolean}
 */
export function isMeasureFilterNode(filter) {
  if (!filter) {
    return false;
  }
  if (filter.operator === 'and' || filter.operator === 'or') {
    return Array.isArray(filter.values) && filter.values.length > 0
      && filter.values.every(isMeasureFilterNode);
  }
  return isMeasureFilterLeaf(filter);
}

/**
 * 展平 filter 列表（含 BaseGroupFilter 的 and/or 树），剥离 `measureFilter` 叶子节点。
 * `measureFilter` 只展开目标 measure.filters 为行级 WHERE，不触发半累加聚合；
 * 剥离后避免跨模型拆桶时误将他表时点指标拉进当前桶的 base_data CTE。
 *
 * @param {any[]} filterList
 * @returns {any[]}
 */
export function flattenNonMeasureFilterLeaves(filterList) {
  const result = [];
  const visited = new Set();
  const visit = (item) => {
    if (!item) {
      return;
    }
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (visited.has(item)) {
      return;
    }
    visited.add(item);
    // 仅对组合过滤节点（BaseGroupFilter：含 values 数组且 operator 为 and/or）展平；
    // BaseTimeDimension 等叶子也有 getMembers() 且返回 [this]，不能无条件递归。
    if (
      typeof item.getMembers === 'function'
      && Array.isArray(item.values)
      && (item.operator === 'and' || item.operator === 'or')
    ) {
      visit(item.getMembers());
      return;
    }
    if (!isMeasureFilterLeaf(item)) {
      result.push(item);
    }
  };
  visit(filterList);
  return result;
}
