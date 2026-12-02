/**
 * Semi-additive (point-in-time / nonAdditiveDimension) query capability.
 *
 * Installed onto BaseQuery.prototype via installQueryCapabilities — method names
 * stay on `this` so dialects and BaseMeasure keep working.
 *
 * New query features should land under adapter/capabilities/, not BaseQuery.js.
 */
import R from 'ramda';

import { UserError } from '../../compiler/UserError';
import {
  flattenNonMeasureFilterLeaves,
} from '../helpers/measureFilterPredicates';

/**
 * 非时点成员可被 `_measure_base` 投影 + 聚合层直渲的聚合类型白名单。
 * 类型处理与 BaseMeasure.semiAdditiveMeasureSql 保持一致；
 * 白名单之外的类型（runningTotal、number 等）走原渲染路径。
 */
const NON_SEMI_AGG_TYPES = new Set(['sum', 'avg', 'min', 'max', 'count', 'count_distinct', 'countDistinct']);

/**
 * Process-wide counter so multi-stage newSubQuery() instances still get
 * distinct CTE names when BaseQuery hoists them into one flat WITH list.
 */
let semiAdditiveCteSeqGlobal = 0;

/**
 * 判断 ordering 维度集合中是否包含指定键（支持 Set 与 Array）。
 *
 * @param {Set<string>|string[]} timeDimensionsForOrdering
 * @param {string} key
 * @returns {boolean}
 */
function hasOrderingDimensionKey(timeDimensionsForOrdering, key) {
  if (!timeDimensionsForOrdering || !key) {
    return false;
  }
  return typeof timeDimensionsForOrdering.has === 'function'
    ? timeDimensionsForOrdering.has(key)
    : timeDimensionsForOrdering.includes(key);
}

export const SemiAdditiveCapability = {
  /**
   * 生成半累加指标的条件聚合 SQL
   * 默认实现使用 FILTER 语法（PostgreSQL 风格）
   *
   * 子类可以重写此方法以支持不支持 FILTER 的数据库（如 MSSQL, Oracle）
   *
   * @param {string} aggregateExpr - 聚合表达式，如 'SUM(balance)'
   * @param {string} condition - 过滤条件，如 'balance = max_balance_window'
   * @returns {string} 条件聚合 SQL
   */
  semiAdditiveAggregateFilter(aggregateExpr, condition) {
    return `${aggregateExpr} FILTER (WHERE ${condition})`;
  },

  /**
   * 生成窗口函数 SQL
   *
   * @param {string} funcName - 窗口函数名，如 'MAX', 'MIN'
   * @param {string} expr - 表达式，如 'balance'
   * @param {string} partitionBy - PARTITION BY 子句
   * @param {string} [orderBy=''] - ORDER BY 子句（可选）
   * @returns {string} 窗口函数 SQL
   */
  semiAdditiveWindowFunction(funcName, expr, partitionBy, orderBy = '') {
    const orderByClause = orderBy ? ` ORDER BY ${orderBy}` : '';
    return `${funcName}(${expr}) OVER (${partitionBy}${orderByClause})`;
  },

  /**
   * 检查数据库是否支持 FILTER 语法
   * 默认为 true，子类可以重写
   *
   * @returns {boolean}
   */
  supportsFilterClause() {
    return true;
  },

  /**
   * 检查是否有半累加指标
   *
   * @param {BaseMeasure[]} measures
   * @returns {boolean}
   */
  hasSemiAdditiveMeasures(measures) {
    return measures && measures.some((m) => {
      const measurePath = m?.expressionPath && m.expressionPath();
      return measurePath && this.shouldUseSemiAdditiveAggregationForMeasurePath(measurePath);
    });
  },

  semiAdditiveOuterSqlReferencesMainCubeAlias(sql) {
    // CTE 化聚合层（matched_data / windowed_data）的合法引用只有投影列别名；
    // 出现 base 表别名（main 桶的 main__、keys+fact 桶的 *_key__）即越层引用，
    // 在 PG 上表现为「丢失FROM子句项」。统一在此拦下，宁可报错不生成非法 SQL。
    return typeof sql === 'string' && (/\bmain__\w+/i.test(sql) || /\w+_key__\w+/i.test(sql));
  },

  directSemiAdditiveMeasurePathsInQuery(measures = this.measures) {
    return new Set(
      (measures || [])
        .filter(m => typeof m.isSemiAdditive === 'function' && m.isSemiAdditive())
        .map(m => m.expressionPath && m.expressionPath())
        .filter(Boolean),
    );
  },

  /**
   * period_average 分子展开时点型基础 measure 时，应像普通 measure 一样 SUM/AVG，
   * 而不是半累加的期初/期末窗口取值。
   *
   * @param {BaseMeasure} measure
   * @returns {boolean}
   */
  shouldUseSemiAdditiveAggregation(measure) {
    if (!measure || typeof measure.isSemiAdditive !== 'function' || !measure.isSemiAdditive()) {
      return false;
    }

    if (this.safeEvaluateSymbolContext().periodAverageNumerator) {
      return false;
    }

    const measurePath = measure.expressionPath && measure.expressionPath();
    if (!measurePath) {
      return true;
    }

    return this.shouldUseSemiAdditiveAggregationForMeasurePath(measurePath);
  },

  /**
   * @param {string} measurePath
   * @returns {boolean}
   */
  shouldUseSemiAdditiveAggregationForMeasurePath(measurePath) {
    if (!measurePath || !this.cubeEvaluator.isMeasure(measurePath)) {
      return false;
    }

    let measure;
    try {
      measure = this.newMeasure(measurePath);
    } catch (e) {
      return false;
    }

    if (!measure.isSemiAdditive()) {
      return false;
    }

    const periodAverageBases = this.periodAverageBaseMeasurePathsInQuery();
    const directSemiAdditive = this.directSemiAdditiveMeasurePathsInQuery();

    if (periodAverageBases.has(measurePath) && !directSemiAdditive.has(measurePath)) {
      return false;
    }

    return true;
  },

  /**
   * 半累加 CTE 外层会通过 renderedReference 复用已投影的半累加指标 SQL。
   * period_average 分子展开时点型基础 measure 时须跳过该引用，改用普通 SUM/AVG。
   *
   * @param {string} measurePath
   * @returns {boolean}
   */
  shouldUseRenderedReferenceForMeasurePath(measurePath) {
    if (!this.safeEvaluateSymbolContext().periodAverageNumerator) {
      return true;
    }

    if (!measurePath || !this.cubeEvaluator.isMeasure(measurePath)) {
      return true;
    }

    try {
      const measure = this.newMeasure(measurePath);
      return !(typeof measure.isSemiAdditive === 'function' && measure.isSemiAdditive());
    } catch (e) {
      return true;
    }
  },

  /**
   * 收集查询指标及其计算表达式递归引用到的半累加指标。
   * 过滤掉行级 `measureFilter`（及其 and/or 组合），避免跨模型拆桶时将他表时点指标
   * 误拉进当前桶的半累加 CTE（引发 `丢失FROM子句项` 或 ordering 列缺失）。
   *
   * @param {BaseMeasure[]} measures
   * @param {Array<BaseFilter>} filters
   * @returns {BaseMeasure[]}
   */
  collectReferencedSemiAdditiveMeasures(measures, filters = []) {
    const explicitMeasurePaths = (measures || [])
      .map(m => m.expressionPath && m.expressionPath())
      .filter(Boolean);

    const nonMeasureFilters = flattenNonMeasureFilterLeaves(filters || []);
    let referencedMemberPaths = [];
    try {
      referencedMemberPaths = this.collectFrom(
        (measures || []).concat(nonMeasureFilters),
        this.collectMemberNamesFor.bind(this),
        'collectMemberNamesFor',
      );
    } catch (e) {
      referencedMemberPaths = [];
    }

    return R.uniq(explicitMeasurePaths.concat(referencedMemberPaths))
      .filter(path => path && this.cubeEvaluator.isMeasure(path))
      .map((path) => {
        try {
          return this.newMeasure(path);
        } catch (e) {
          return null;
        }
      })
      .filter(m => m && m.isSemiAdditive && m.isSemiAdditive())
      .filter(m => this.shouldUseSemiAdditiveAggregationForMeasurePath(m.expressionPath()));
  },

  /**
   * 将半累加指标的 nonAdditiveDimension.name 规范化为全限定维度路径（`cube.dim`）。
   * 若已包含 cube 前缀则原样保留，否则补上该指标自身所属 cube。
   *
   * @param {BaseMeasure} measure
   * @param {{ name?: string }} config
   * @returns {string|null}
   */
  resolveSemiAdditiveOrderingDimensionPath(measure, config) {
    if (!config || !config.name) {
      return null;
    }
    if (config.name.includes('.')) {
      return config.name;
    }
    const cubeName = measure && measure.cube && measure.cube().name;
    return cubeName ? `${cubeName}.${config.name}` : null;
  },

  /**
   * True if the current query lists any semi-additive measure (nonAdditiveDimension).
   * Used with `this.from` so multi-stage subqueries still run regularMeasuresSubQuery.
   */
  queryHasSemiAdditiveMeasures() {
    return (this.measures || []).some((m) => {
      const measurePath = m?.expressionPath && m.expressionPath();
      return measurePath && this.shouldUseSemiAdditiveAggregationForMeasurePath(measurePath);
    });
  },

  /**
   * True if any measure referenced by the query (including via calculated / multi-stage SQL) is semi-additive.
   * Used so Tesseract falls back when the user selects only e.g. `m - m_last_year` while `m` has nonAdditiveDimension.
   */
  queryReferencesSemiAdditiveMeasures() {
    let names;
    try {
      names = this.collectAllMemberNames();
    } catch (e) {
      return false;
    }
    if (!names || !names.length) {
      return false;
    }
    return names.some((path) => this.shouldUseSemiAdditiveAggregationForMeasurePath(path));
  },

  /**
   * Unique key for projecting a dimension into semi-additive base_data/windowed_data.
   * Time dimensions with different granularities share expressionPath() but need
   * separate columns (e.g. distr_date day + month).
   *
   * @param {*} dimension
   * @returns {string|null}
   */
  semiAdditiveDimensionProjectionKey(dimension) {
    const path = dimension.expressionPath && dimension.expressionPath();
    if (!path) {
      return null;
    }
    const granularity = dimension.granularity;
    return granularity ? `${path}.${granularity}` : path;
  },

  /**
   * 在半累加 CTE（base_data / windowed_data）上构建指标查询。
   * regularMeasuresSubQuery 与 aggregateSubQuery（multiplied + 跨 cube 过滤）共用。
   *
   * @param {BaseMeasure[]} measures
   * @param {Array<BaseFilter>} filters
   * @param {string} baseFromSql
   * @param {{
   *   skipBaseWhere?: boolean,
   *   inlineWhereConditions?: string[],
   *   dimensionSourceAlias?: string,
   * }} [options]
   * @returns {string}
   */
  buildSemiAdditiveMeasuresQuery(measures, filters, baseFromSql, options = {}) {
    const {
      skipBaseWhere = false,
      inlineWhereConditions = [],
      dimensionSourceAlias,
    } = options;

    const semiAdditiveMeasuresForCte = this.collectReferencedSemiAdditiveMeasures(measures, filters);

    const unaggregatedColumns = [];
    const pushedDimensionPaths = new Set();
    const dimensionsForSemiAdditiveRemap = [];

    const pushDimensionColumns = (d) => {
      const path = this.semiAdditiveDimensionProjectionKey(d);
      if (!path || pushedDimensionPaths.has(path)) {
        return;
      }
      pushedDimensionPaths.add(path);
      const cols = d.selectColumns && d.selectColumns();
      if (cols) {
        cols.forEach(col => unaggregatedColumns.push(col));
      }
      dimensionsForSemiAdditiveRemap.push(d);
    };

    if (dimensionSourceAlias) {
      this.dimensionsForSelect().forEach((d) => {
        const path = this.semiAdditiveDimensionProjectionKey(d);
        if (!path || pushedDimensionPaths.has(path)) {
          return;
        }
        // timeDimension 仅 dateRange（无 granularity）时 aliasName() 为 null；
        // 不可投影成 `${keys}.null as null`（JS 模板会把 null 拼成字面量 "null"）。
        const alias = d.aliasName && d.aliasName();
        if (!alias) {
          return;
        }
        pushedDimensionPaths.add(path);
        // Project keys columns under flat aliases so windowed_data can reference them
        // (base_data has no `keys` table alias — only the projected column names).
        unaggregatedColumns.push(`${dimensionSourceAlias}.${alias} as ${alias}`);
        dimensionsForSemiAdditiveRemap.push(d);
      });
    } else {
      this.dimensionsForSelect().forEach(pushDimensionColumns);
    }

    // aggregateSubQuery 的 keys 子查询已应用跨 cube 过滤；filter 维度不在 keys+fact join 中，勿注入 base_data。
    const implicitDimensionPaths = dimensionSourceAlias
      ? []
      : R.uniq(
        this.collectFrom(
          measures.concat(semiAdditiveMeasuresForCte).concat(filters),
          this.collectMemberNamesFor.bind(this),
          'collectMemberNamesFor',
        ).filter((p) => this.cubeEvaluator.isDimension(p))
      );
    implicitDimensionPaths.forEach((p) => {
      if (!pushedDimensionPaths.has(p)) {
        pushDimensionColumns(this.newDimension(p));
      }
    });

    // windowGroupings 维度必须出现在 base_data，否则 windowed_data 的 PARTITION BY 引用不存在的列别名
    semiAdditiveMeasuresForCte.forEach((measure) => {
      const config = measure.nonAdditiveConfig;
      if (!config?.windowGroupings?.length) {
        return;
      }
      const cubeName = measure.cube().name;
      config.windowGroupings.forEach((grouping) => {
        const groupingPath = grouping.includes('.') ? grouping : `${cubeName}.${grouping}`;
        const dim = this.newDimension(groupingPath);
        const path = this.semiAdditiveDimensionProjectionKey(dim);
        if (!path || pushedDimensionPaths.has(path)) {
          return;
        }
        pushDimensionColumns(dim);
      });
    });

    semiAdditiveMeasuresForCte.forEach(measure => {
      const baseSql = this.semiAdditiveMeasureRawSql(measure);
      const rawColumnName = `_${measure.unescapedAliasName()}_raw`;
      unaggregatedColumns.push(`${baseSql} as ${this.escapeColumnName(rawColumnName)}`);
    });

    this.queryPeriodAverageMeasures(measures).forEach((paMeasure) => {
      const baseSql = this.periodAverageSemiAdditiveBaseRawSql(paMeasure);
      if (!baseSql) {
        return;
      }
      unaggregatedColumns.push(
        `${baseSql} as ${this.periodAverageSemiAdditiveBaseColumnAlias(paMeasure)}`,
      );
    });

    // 按每个半累加指标各自的 cube 解析全限定 ordering 维度路径，避免跨模型同桶时
    // 全部挂在第一个指标所属 cube 下导致找不到异名列或漏投影同名列。
    const timeDimensionsForOrdering = new Set();

    semiAdditiveMeasuresForCte.forEach((measure) => {
      const dimensionPath = this.resolveSemiAdditiveOrderingDimensionPath(
        measure,
        measure.nonAdditiveConfig,
      );
      if (dimensionPath) {
        timeDimensionsForOrdering.add(dimensionPath);
      }
    });

    timeDimensionsForOrdering.forEach((dimensionPath) => {
      const dimension = this.newDimension(dimensionPath);
      // Layer B: ordering 用裸列（不做 CONVERT_TZ），MAX/MIN 比较更便宜且语义与同偏移 TZ 一致
      const orderingSql = this.semiAdditiveOrderingColumnSql(dimension);
      const unescapedAlias = dimension.unescapedAliasName();
      const columnAlias = `_${unescapedAlias}_for_ordering`;
      unaggregatedColumns.push(`${orderingSql} as ${this.escapeColumnName(columnAlias)}`);
    });

    measures.forEach((measure) => {
      const baseCol = this.semiAdditiveNonSemiMeasureBaseColumn(measure);
      if (!baseCol) {
        return;
      }
      // base_data 投影层完成 schema filters（rawMeasureSql 内展开为 CASE WHEN），
      // 聚合层直接聚合投影列 —— 见 semiAdditiveNonSemiMeasureBaseColumn。
      const baseWithFilters = this.rawMeasureSql(measure);
      unaggregatedColumns.push(`${baseWithFilters} as ${this.escapeColumnName(baseCol)}`);
    });

    const whereClause = skipBaseWhere
      ? ''
      : ` ${this.baseWhere(filters.concat(inlineWhereConditions))}`;
    const innerQuery = `SELECT ${unaggregatedColumns.join(', ')} FROM ${baseFromSql}${whereClause}`;

    return this.buildSemiAdditiveCTEQuery(
      innerQuery,
      measures,
      unaggregatedColumns,
      timeDimensionsForOrdering,
      dimensionsForSemiAdditiveRemap,
      semiAdditiveMeasuresForCte,
    );
  },

  /**
   * 将非半累加指标 SQL 中的主表限定列替换为 windowed_data 中的投影列别名。
   *
   * @param {*} measure
   * @param {string} sql
   * @returns {string}
   */
  rewriteSemiAdditiveOuterMeasureSql(measure, sql) {
    if (this.isPeriodAverageMeasure(measure)) {
      const basePath = this.periodAverageBaseMeasurePath(measure);
      if (basePath) {
        const baseMeasure = this.newMeasure(basePath);
        const baseDef = baseMeasure.measureDefinition();
        const baseEvaluated = baseDef?.sql && this.evaluateSql(baseMeasure.cube().name, baseDef.sql);
        if (baseEvaluated != null) {
          const rawStr = String(baseEvaluated).trim();
          const cubeAlias = this.cubeAlias(baseMeasure.cube().name);
          const replacement = this.periodAverageSemiAdditiveBaseColumnAlias(measure);
          const prefixedUnquoted = `${cubeAlias}.${rawStr}`;
          if (sql.includes(prefixedUnquoted)) {
            return sql.split(prefixedUnquoted).join(replacement);
          }
          const prefixedQuoted = `${cubeAlias}.${this.escapeColumnName(rawStr)}`;
          if (sql.includes(prefixedQuoted)) {
            return sql.split(prefixedQuoted).join(replacement);
          }
        }
      }
      return sql;
    }

    const def = measure.measureDefinition();
    const baseSql = def && def.sql;
    if (baseSql == null || baseSql === '') {
      return sql;
    }
    const evaluatedBase = this.evaluateSql(measure.cube().name, baseSql);
    if (evaluatedBase == null) {
      return sql;
    }
    const rawStr = String(evaluatedBase).trim();
    if (!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(rawStr)) {
      return sql;
    }
    const replacement = this.escapeColumnName(`_${measure.unescapedAliasName()}_measure_base`);
    const cubeAlias = this.cubeAlias(measure.cube().name);
    const prefixedUnquoted = `${cubeAlias}.${rawStr}`;
    if (sql.includes(prefixedUnquoted)) {
      return sql.split(prefixedUnquoted).join(replacement);
    }
    const prefixedQuoted = `${cubeAlias}.${this.escapeColumnName(rawStr)}`;
    if (sql.includes(prefixedQuoted)) {
      return sql.split(prefixedQuoted).join(replacement);
    }
    return sql;
  },

  /**
   * 桶内非时点成员的半可加 CTE 投影约定：
   * base_data 投影 `_measure_base`（经 rawMeasureSql，schema filters 以 CASE WHEN 完成），
   * 聚合层直接聚合该列。否则非时点成员的 filter 谓词留在 CTE 化聚合层，引用
   * keys+fact 内层别名 → 「丢失FROM子句项」。
   *
   * @param {BaseMeasure} measure 非时点成员
   * @returns {string|null} 投影列别名（未转义）；成员不可投影（sql 非简单列）时返回 null
   */
  semiAdditiveNonSemiMeasureBaseColumn(measure) {
    if (!measure || (measure.isSemiAdditive && measure.isSemiAdditive())) {
      return null;
    }
    if (this.isPeriodAverageMeasure(measure)) {
      return null;
    }
    const def = measure.measureDefinition();
    const baseSql = def && def.sql;
    if (baseSql == null || baseSql === '') {
      return null;
    }
    const evaluatedBase = this.evaluateSql(measure.cube().name, baseSql);
    if (evaluatedBase == null) {
      return null;
    }
    const rawStr = String(evaluatedBase).trim();
    if (!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(rawStr)) {
      return null;
    }
    return `_${measure.unescapedAliasName()}_measure_base`;
  },

  /**
   * 生成半可加 CTE base_data 中的原始 measure 列 SQL。
   *
   * 不能走完整的 evaluateSymbolSql(..., 'measure')，否则像 `balance * 2` 会被误判为成员引用，
   * 且会提前套上聚合。这里只 evaluate 原始 sql 并应用 schema filters（与普通 measure 一致）。
   *
   * @param {BaseMeasure} measure
   * @returns {string}
   */
  semiAdditiveMeasureRawSql(measure) {
    return this.rawMeasureSql(measure);
  },

  /**
   * 为半累加指标构建 CTE 重写的查询。
   * max/min/first/last 优先走 partition_bounds + JOIN（避免对全量行做窗口函数）；
   * avg 等场景回退到 windowed_data + OVER。
   *
   * @param {string} originalQuery - 未聚合的内部查询
   * @param {BaseMeasure[]} measures - 所有measures
   * @param {string[]} baseColumns - 基础列的 SELECT 表达式列表（维度 + 原始数据列）
   * @param {string[]} timeDimensionsForOrdering - 用于 ORDER BY 的时间维度名称列表
   * @param {unknown[]} [dimensionsForSemiAdditiveRemap] - 需映射到列别名的维度（含 measure 隐式依赖）
   * @param {BaseMeasure[]} [semiAdditiveMeasuresForCte] - CTE 中需要投影的半累加指标（含隐式依赖）
   * @returns {string} 重写后的CTE查询
   */
  buildSemiAdditiveCTEQuery(
    originalQuery,
    measures,
    baseColumns,
    timeDimensionsForOrdering = [],
    dimensionsForSemiAdditiveRemap = [],
    semiAdditiveMeasuresForCte = null,
  ) {
    const semiAdditiveMeasures = semiAdditiveMeasuresForCte ||
      measures.filter((m) => {
        const measurePath = m?.expressionPath && m.expressionPath();
        return measurePath && this.shouldUseSemiAdditiveAggregationForMeasurePath(measurePath);
      });

    if (semiAdditiveMeasures.length === 0) {
      return originalQuery;
    }

    if (this.canUseSemiAdditiveJoinPath(semiAdditiveMeasures)) {
      return this.buildSemiAdditiveJoinQuery(
        originalQuery,
        measures,
        baseColumns,
        timeDimensionsForOrdering,
        dimensionsForSemiAdditiveRemap,
        semiAdditiveMeasures,
      );
    }

    return this.buildSemiAdditiveWindowQuery(
      originalQuery,
      measures,
      baseColumns,
      timeDimensionsForOrdering,
      dimensionsForSemiAdditiveRemap,
      semiAdditiveMeasures,
    );
  },

  /**
   * max/min/first/last 可用 GROUP BY + JOIN 等价替换窗口函数；avg 需保留 OVER。
   *
   * @param {BaseMeasure[]} semiAdditiveMeasures
   * @returns {boolean}
   */
  canUseSemiAdditiveJoinPath(semiAdditiveMeasures) {
    if (!semiAdditiveMeasures || !semiAdditiveMeasures.length) {
      return false;
    }
    const joinCompatible = ['max', 'min', 'first', 'last'];
    return semiAdditiveMeasures.every((measure) => {
      const config = measure.nonAdditiveConfig;
      if (!config || !config.windowChoice) {
        return false;
      }
      return joinCompatible.includes(config.windowChoice);
    });
  },

  /**
   * Layer B: 半累加 ordering 列尽量用维度裸 SQL（不做 CONVERT_TZ）。
   * 同一偏移下 MAX/MIN 选型不变，但全量扫描时少一轮时区转换。
   *
   * @param {*} dimension
   * @returns {string}
   */
  semiAdditiveOrderingColumnSql(dimension) {
    try {
      const def = dimension.dimensionDefinition && dimension.dimensionDefinition();
      if (def && def.sql) {
        const cubeName = dimension.path()[0];
        return this.autoPrefixWithCubeName(
          cubeName,
          this.evaluateSql(cubeName, def.sql),
          false,
        );
      }
    } catch (e) {
      // fall through
    }
    return this.dimensionSql(dimension);
  },

  /**
   * 提取 baseColumns 中的列别名列表。
   *
   * @param {string[]} baseColumns
   * @returns {string[]}
   */
  semiAdditiveBaseColumnAliases(baseColumns) {
    return baseColumns.map(colExpr => {
      const asMatch = colExpr.match(/ as\s+(\S+?)$/i);
      let alias;
      if (asMatch) {
        alias = asMatch[1].trim();
      } else {
        const parts = colExpr.split(/\s+/);
        alias = parts[parts.length - 1];
      }
      alias = this.unquotedColumnName(alias);
      return alias ? this.escapeColumnName(alias) : null;
    }).filter(alias => alias);
  },

  /**
   * 构建半累加最终 SELECT 的维度/指标列（JOIN / Window 路径共用）。
   *
   * @param {BaseMeasure[]} measures
   * @param {BaseMeasure[]} semiAdditiveMeasures
   * @param {unknown[]} dimensionsForSemiAdditiveRemap
   * @returns {{ dimensionColumns: string[], selectColumns: string, groupByClause: string }}
   */
  /**
   * 非时点成员在半可加 CTE 聚合层上的聚合表达式：直接聚合 base_data 投影列
   * `_measure_base`（schema filters 已在投影层以 CASE WHEN 完成）。
   * 类型处理与 BaseMeasure.semiAdditiveMeasureSql 一致（countDistinct 方言化、SUM/COUNT 包 COALESCE）。
   *
   * @param {BaseMeasure} measure
   * @param {string} baseCol 未转义的投影列别名
   * @returns {string}
   */
  semiAdditiveNonSemiMeasureAggSql(measure, baseCol) {
    const def = measure.measureDefinition();
    const measureType = def.type;
    const escapedCol = this.escapeColumnName(baseCol);
    let expr;
    if (measureType === 'count_distinct' || measureType === 'countDistinct') {
      expr = this.renderSqlMeasure(
        measure.measure.split('.').pop() || measure.measure,
        escapedCol,
        { ...def, type: 'countDistinct' },
        measure.cube().name,
        null,
        [],
      );
    } else {
      expr = `${String(measureType).toUpperCase()}(${escapedCol})`;
    }
    if (
      ['SUM', 'COUNT'].includes(String(measureType).toUpperCase())
      || measureType === 'count_distinct'
      || measureType === 'countDistinct'
    ) {
      expr = `COALESCE(${expr}, 0)`;
    }
    return expr;
  },

  buildSemiAdditiveOuterSelect(measures, semiAdditiveMeasures, dimensionsForSemiAdditiveRemap) {
    const renderedRefFromDims = R.fromPairs(
      (dimensionsForSemiAdditiveRemap || [])
        .filter(d => d.expressionPath && d.aliasName && d.aliasName())
        .map(d => [d.expressionPath(), d.aliasName()])
    );

    const renderedRefFromSemiAdditiveMeasures = R.fromPairs(
      semiAdditiveMeasures.map((m) => [m.measure, m.measureSql()])
    );

    const semiAdditiveCteRenderedReference = {
      ...renderedRefFromDims,
      ...renderedRefFromSemiAdditiveMeasures,
    };

    // 时间维度无 granularity（仅 dateRange 用于过滤）时 aliasName() 返回 null，
    // 它们不参与半累加最终 SELECT/GROUP BY 的投影。过滤掉空别名，避免生成
    // 形如 `SELECT , <measure>` / `GROUP BY ` 的非法 SQL。
    const dimensionColumns = this.dimensionsForSelect().map(d => d.aliasName()).filter(Boolean);
    const measureColumns = measures.map(m => {
      if (this.shouldUseSemiAdditiveAggregation(m)) {
        // 半累加指标：使用 measureSql() 生成聚合表达式
        const sql = m.measureSql();
        const alias = m.aliasName();
        return `${sql} as ${alias}`;
      }
      if (this.isPeriodAverageMeasure(m)) {
        const rendered = this.renderPeriodAverageSemiAdditiveMeasureSql(m);
        if (rendered) {
          return rendered;
        }
      }
      // 桶内非时点成员：schema filters 已在 base_data 的 _measure_base 投影层完成，
      // 聚合层直接聚合投影列。不走 measureSql 渲染 —— 否则 filter 谓词引用
      // keys+fact 内层别名（*__key__*）在 CTE 化聚合层报「丢失FROM子句项」。
      const baseCol = this.semiAdditiveNonSemiMeasureBaseColumn(m);
      if (baseCol && NON_SEMI_AGG_TYPES.has(String(m.measureDefinition().type))) {
        return `${this.semiAdditiveNonSemiMeasureAggSql(m, baseCol)} as ${m.aliasName()}`;
      }
      const sql = this.evaluateSymbolSqlWithContext(
        () => m.measureSql(),
        { renderedReference: semiAdditiveCteRenderedReference },
      );
      let rewritten = this.rewriteSemiAdditiveOuterMeasureSql(m, sql);
      if (this.semiAdditiveOuterSqlReferencesMainCubeAlias(rewritten) && this.isPeriodAverageMeasure(m)) {
        const rendered = this.renderPeriodAverageSemiAdditiveMeasureSql(m);
        if (rendered) {
          return rendered;
        }
      }
      if (this.semiAdditiveOuterSqlReferencesMainCubeAlias(rewritten)) {
        throw new UserError(
          `Measure '${m.measure}' references the base table inside semi-additive windowed_data aggregation. `
          + 'Ensure period_average is configured on this measure and recompile the schema.',
        );
      }
      return `${rewritten} as ${m.aliasName()}`;
    });
    const selectColumns = [...dimensionColumns, ...measureColumns].join(', ');
    const groupByClause = (this.ungrouped || !dimensionColumns.length)
      ? ''
      : ` GROUP BY ${dimensionColumns.join(', ')}`;

    return { dimensionColumns, selectColumns, groupByClause };
  },

  /**
   * 解析 partition 表达式列表（不含 PARTITION BY 关键字）。
   * 直接复用 buildSemiAdditivePartitionBy 的 clauses 构建逻辑，避免按逗号拆分破坏 DATE_FORMAT 等表达式。
   *
   * @param {BaseMeasure} measure
   * @param {object} config
   * @param {string[]|Set} timeDimensionsForOrdering
   * @returns {string[]}
   */
  buildSemiAdditivePartitionExprs(measure, config, timeDimensionsForOrdering = []) {
    return this.collectSemiAdditivePartitionClauses(measure, config, timeDimensionsForOrdering);
  },

  /**
   * 收集半累加 PARTITION BY / bounds GROUP BY 表达式（有序数组）。
   *
   * @param {BaseMeasure} measure
   * @param {object} config
   * @param {string[]|Set} timeDimensionsForOrdering
   * @returns {string[]}
   */
  collectSemiAdditivePartitionClauses(measure, config, timeDimensionsForOrdering = []) {
    const clauses = [];
    const cubeName = measure.cube().name;
    const dimensionPath = this.resolveSemiAdditiveOrderingDimensionPath(measure, config);
    if (!dimensionPath) {
      return clauses;
    }

    const queryTimeDimensions = this.timeDimensions || [];

    // 1. 优先精确匹配本指标自身的 ordering 时间维度（同 cube 且同路径）
    const exactMatchingTimeDims = queryTimeDimensions.filter((td) => {
      const tdPath = td.dimension || `${td.cube ? td.cube().name : cubeName}.${td.name}`;
      return tdPath === dimensionPath;
    });

    let finestGranularity = null;
    exactMatchingTimeDims.forEach((td) => {
      if (td.granularity) {
        finestGranularity = finestGranularity
          ? this.minGranularity(finestGranularity, td.granularity)
          : td.granularity;
      }
    });

    if (finestGranularity) {
      const dimension = this.newDimension(dimensionPath);
      const unescapedAlias = dimension.unescapedAliasName();
      const columnAlias = `_${unescapedAlias}_for_ordering`;
      const escapedColumnAlias = this.escapeColumnName(columnAlias);

      const timeGroupedSql = this.timeGroupedColumn(finestGranularity, escapedColumnAlias);
      clauses.push(timeGroupedSql);
    } else {
      // 2. 跨模型（或异名时间列）按时间粒度分组：
      //    按 base_data 已投影的查询时间分组列别名（每个独立时间维取最细粒度集合）分区。
      //    - 解决异名时间列无法匹配 granularity 而退化为全局 MAX/MIN 的问题；
      //    - 避免粗粒度 join（如 org_id + stat_year）下对被关联表自身时间列做 date_trunc，
      //      导致被关联表多月月末值在按主表月份 GROUP BY 时被叠加翻倍。
      const groupedQueryTimeDims = queryTimeDimensions.filter(
        (td) => td.granularity && td.aliasName && td.aliasName()
      );
      if (groupedQueryTimeDims.length > 0) {
        const isCoarserThan = (granA, granB) => {
          if (!granA || !granB || granA === granB) {
            return false;
          }
          const hierarchy = this.granularityParentHierarchy && this.granularityParentHierarchy(granA);
          return Array.isArray(hierarchy) && hierarchy.includes(granB);
        };

        const byDimPath = new Map();
        groupedQueryTimeDims.forEach((td) => {
          const tdPath = td.dimension || (td.expressionPath && td.expressionPath()) || td.aliasName();
          if (!byDimPath.has(tdPath)) {
            byDimPath.set(tdPath, []);
          }
          byDimPath.get(tdPath).push(td);
        });

        const pushedAliases = new Set();
        byDimPath.forEach((tds) => {
          // 仅保留不被同一时间维度上更细粒度覆盖的粒度（如 year+month 留 month；week+month 均留）
          const minimalTds = tds.filter(
            (td) => !tds.some((other) => other !== td && isCoarserThan(td.granularity, other.granularity))
          );
          minimalTds.forEach((td) => {
            const alias = td.aliasName();
            if (alias && !pushedAliases.has(alias)) {
              pushedAliases.add(alias);
              clauses.push(alias);
            }
          });
        });
      }
    }

    if (config.windowGroupings) {
      config.windowGroupings.forEach(grouping => {
        const groupingPath = grouping.includes('.') ? grouping : `${cubeName}.${grouping}`;
        const dimensionAlias = this.aliasName(groupingPath);
        clauses.push(this.escapeColumnName(dimensionAlias));
      });
    }

    return clauses;
  },

  /**
   * windowChoice → MIN/MAX 聚合函数。
   *
   * @param {string} windowChoice
   * @returns {'MIN'|'MAX'}
   */
  semiAdditiveBoundaryAggFunc(windowChoice) {
    const ascendingChoices = ['first', 'min'];
    return ascendingChoices.includes(windowChoice) ? 'MIN' : 'MAX';
  },

  /**
   * NULL-safe 等值（与窗口 PARTITION BY NULL 行为一致）。
   * 标准 SQL：`a = b OR (a IS NULL AND b IS NULL)`，全库通用。
   *
   * @param {string} leftSql
   * @param {string} rightSql
   * @returns {string}
   */
  semiAdditiveNullSafeEqual(leftSql, rightSql) {
    return `((${leftSql}) = (${rightSql}) OR ((${leftSql}) IS NULL AND (${rightSql}) IS NULL))`;
  },

  /**
   * CTE names for semi-additive join/window paths.
   * Always unique so flat WITH hoisting (multi-stage) never collides across branches.
   */
  allocateSemiAdditiveCteNames() {
    const s = ++semiAdditiveCteSeqGlobal;
    return {
      base: `base_data_${s}`,
      matched: `matched_data_${s}`,
      windowed: `windowed_data_${s}`,
      partitionBounds: (groupIndex) => `partition_bounds_${s}_${groupIndex}`,
    };
  },

  /**
   * When true, join/window semi-additive SQL uses nested subqueries instead of WITH.
   * Dialects that cannot use WITH at all may override; default relies on BaseQuery WITH hoist.
   */
  semiAdditivePreferSubqueriesOverWith() {
    return false;
  },

  /**
   * Layer A: partition_bounds（GROUP BY 求边界）+ JOIN，替代全量窗口函数。
   * 边界列名仍为 `${alias}_min_ds`，与 BaseMeasure.semiAdditiveMeasureSql 兼容。
   */
  buildSemiAdditiveJoinQuery(
    originalQuery,
    measures,
    baseColumns,
    timeDimensionsForOrdering = [],
    dimensionsForSemiAdditiveRemap = [],
    semiAdditiveMeasures = [],
  ) {
    const cteNames = this.allocateSemiAdditiveCteNames();
    const baseColumnAliases = this.semiAdditiveBaseColumnAliases(baseColumns);
    const { selectColumns, groupByClause } = this.buildSemiAdditiveOuterSelect(
      measures,
      semiAdditiveMeasures,
      dimensionsForSemiAdditiveRemap,
    );

    // 按 partition 签名分组，同分区的 max/min 合并进一个 bounds CTE
    const partitionGroups = [];
    const groupKeyToIndex = new Map();

    semiAdditiveMeasures.forEach((measure) => {
      const config = measure.nonAdditiveConfig;
      if (!config) {
        return;
      }
      const timeDimColumn = this.getSemiAdditiveTimeDimensionColumn(
        measure,
        config,
        timeDimensionsForOrdering,
      );
      if (!timeDimColumn) {
        return;
      }
      const partitionExprs = this.buildSemiAdditivePartitionExprs(
        measure,
        config,
        timeDimensionsForOrdering,
      );
      const signature = partitionExprs.join('\u0001');
      let groupIndex = groupKeyToIndex.get(signature);
      if (groupIndex == null) {
        groupIndex = partitionGroups.length;
        groupKeyToIndex.set(signature, groupIndex);
        partitionGroups.push({
          partitionExprs,
          boundaries: [],
        });
      }
      const aggFunc = this.semiAdditiveBoundaryAggFunc(config.windowChoice);
      const boundaryAlias = this.escapeColumnName(`${measure.unescapedAliasName()}_min_ds`);
      partitionGroups[groupIndex].boundaries.push({
        measure,
        timeDimColumn,
        aggFunc,
        boundaryAlias,
      });
    });

    // 无可用 boundary（缺少 ordering 列）时回退窗口路径
    if (!partitionGroups.length || partitionGroups.every(g => !g.boundaries.length)) {
      return this.buildSemiAdditiveWindowQuery(
        originalQuery,
        measures,
        baseColumns,
        timeDimensionsForOrdering,
        dimensionsForSemiAdditiveRemap,
        semiAdditiveMeasures,
      );
    }

    const boundsLayers = [];
    const boundarySelectAliases = [];

    partitionGroups.forEach((group, groupIndex) => {
      const boundsAlias = cteNames.partitionBounds(groupIndex);
      const partitionSelectParts = group.partitionExprs.map((expr, i) => (
        `${expr} as ${this.escapeColumnName(`__sa_p${groupIndex}_${i}`)}`
      ));
      const boundarySelectParts = group.boundaries.map((b) => (
        `${b.aggFunc}(${b.timeDimColumn}) as ${b.boundaryAlias}`
      ));
      const selectParts = partitionSelectParts.concat(boundarySelectParts);
      const groupByClauseBounds = group.partitionExprs.length
        ? ` GROUP BY ${group.partitionExprs.join(', ')}`
        : '';

      let onSql = null;
      let joinKeyword = 'CROSS JOIN';
      if (group.partitionExprs.length) {
        // NULL-safe：分区键为 NULL 时仍匹配（与窗口 PARTITION BY NULL 行为一致）
        const nullSafeOnParts = group.partitionExprs.map((expr, i) => {
          const pbCol = `${boundsAlias}.${this.escapeColumnName(`__sa_p${groupIndex}_${i}`)}`;
          return this.semiAdditiveNullSafeEqual(expr, pbCol);
        });
        joinKeyword = 'INNER JOIN';
        onSql = nullSafeOnParts.join(' AND ');
      }

      boundsLayers.push({
        boundsAlias,
        selectSql: `SELECT ${selectParts.join(', ')}`,
        groupByClauseBounds,
        joinKeyword,
        onSql,
      });

      group.boundaries.forEach((b) => {
        boundarySelectAliases.push(
          `${boundsAlias}.${b.boundaryAlias} as ${b.boundaryAlias}`
        );
      });
    });

    const matchedSelect = [
      ...baseColumnAliases.map(a => `${cteNames.base}.${a}`),
      ...boundarySelectAliases,
    ].join(', ');

    return this.assembleSemiAdditiveJoinSql({
      originalQuery,
      cteNames,
      boundsLayers,
      matchedSelect,
      selectColumns,
      groupByClause,
    });
  },

  /**
   * Assemble join-path semi-additive SQL as WITH CTEs or nested subqueries.
   */
  assembleSemiAdditiveJoinSql({
    originalQuery,
    cteNames,
    boundsLayers,
    matchedSelect,
    selectColumns,
    groupByClause,
  }) {
    if (this.semiAdditivePreferSubqueriesOverWith()) {
      const asJoin = this.asSyntaxJoin || 'AS';
      const joinSql = boundsLayers.map((layer) => {
        const derived = `(${layer.selectSql} FROM (${originalQuery}) ${asJoin} ${cteNames.base}${layer.groupByClauseBounds}) ${asJoin} ${layer.boundsAlias}`;
        return layer.onSql
          ? `${layer.joinKeyword} ${derived} ON ${layer.onSql}`
          : `${layer.joinKeyword} ${derived}`;
      }).join('\n  ');

      return `SELECT ${selectColumns} FROM (
  SELECT ${matchedSelect}
  FROM (${originalQuery}) ${asJoin} ${cteNames.base}
  ${joinSql}
) ${asJoin} ${cteNames.matched}${groupByClause}`;
    }

    const boundsCteParts = boundsLayers.map((layer) => (
      `${layer.boundsAlias} AS (\n  ${layer.selectSql}\n  FROM ${cteNames.base}${layer.groupByClauseBounds}\n)`
    ));
    const joinClauses = boundsLayers.map((layer) => (
      layer.onSql
        ? `${layer.joinKeyword} ${layer.boundsAlias} ON ${layer.onSql}`
        : `${layer.joinKeyword} ${layer.boundsAlias}`
    ));

    return `WITH ${cteNames.base} AS (
  ${originalQuery}
), ${boundsCteParts.join(',\n')}, ${cteNames.matched} AS (
  SELECT ${matchedSelect}
  FROM ${cteNames.base}
  ${joinClauses.join('\n  ')}
)
SELECT ${selectColumns} FROM ${cteNames.matched}${groupByClause}`;
  },

  /**
   * Layer D / fallback: 原 windowed_data + OVER 路径。
   */
  buildSemiAdditiveWindowQuery(
    originalQuery,
    measures,
    baseColumns,
    timeDimensionsForOrdering = [],
    dimensionsForSemiAdditiveRemap = [],
    semiAdditiveMeasures = [],
  ) {
    const windowExpressions = semiAdditiveMeasures.flatMap(measure => {
      const config = measure.nonAdditiveConfig;
      if (!config) return [];

      const partitionBy = this.buildSemiAdditivePartitionBy(measure, config, timeDimensionsForOrdering);
      const timeDimColumn = this.getSemiAdditiveTimeDimensionColumn(measure, config, timeDimensionsForOrdering);

      if (!timeDimColumn) {
        return [];
      }

      const windowColumnName = this.escapeColumnName(`${measure.unescapedAliasName()}_min_ds`);
      const ascendingChoices = ['first', 'min'];
      const descendingChoices = ['last', 'max'];

      let timeWindowFunc;
      if (ascendingChoices.includes(config.windowChoice)) {
        timeWindowFunc = `MIN(${timeDimColumn}) OVER (${partitionBy})`;
      } else if (descendingChoices.includes(config.windowChoice)) {
        timeWindowFunc = `MAX(${timeDimColumn}) OVER (${partitionBy})`;
      } else {
        timeWindowFunc = `MIN(${timeDimColumn}) OVER (${partitionBy})`;
      }

      return [
        `${timeWindowFunc} as ${windowColumnName}`,
      ];
    });

    const cteNames = this.allocateSemiAdditiveCteNames();
    const baseColumnAliases = this.semiAdditiveBaseColumnAliases(baseColumns);
    const { selectColumns, groupByClause } = this.buildSemiAdditiveOuterSelect(
      measures,
      semiAdditiveMeasures,
      dimensionsForSemiAdditiveRemap,
    );

    return this.assembleSemiAdditiveWindowSql({
      originalQuery,
      cteNames,
      baseColumnAliases,
      windowExpressions,
      selectColumns,
      groupByClause,
    });
  },

  /**
   * Assemble window-path semi-additive SQL as WITH CTEs or nested subqueries.
   */
  assembleSemiAdditiveWindowSql({
    originalQuery,
    cteNames,
    baseColumnAliases,
    windowExpressions,
    selectColumns,
    groupByClause,
  }) {
    if (this.semiAdditivePreferSubqueriesOverWith()) {
      const asJoin = this.asSyntaxJoin || 'AS';
      return `SELECT ${selectColumns} FROM (
  SELECT ${baseColumnAliases.join(', ')}, ${windowExpressions.join(', ')}
  FROM (${originalQuery}) ${asJoin} ${cteNames.base}
) ${asJoin} ${cteNames.windowed}${groupByClause}`;
    }

    return `WITH ${cteNames.base} AS (
  ${originalQuery}
), ${cteNames.windowed} AS (
  SELECT ${baseColumnAliases.join(', ')}, ${windowExpressions.join(', ')}
  FROM ${cteNames.base}
)
SELECT ${selectColumns} FROM ${cteNames.windowed}${groupByClause}`;
  },

  /**
   * 为半累加指标构建 PARTITION BY 子句
   *
   * @param {BaseMeasure} measure
   * @param {NonAdditiveDimensionConfig} config
   * @returns {string}
   */
  buildSemiAdditivePartitionBy(measure, config, timeDimensionsForOrdering = []) {
    const clauses = this.collectSemiAdditivePartitionClauses(
      measure,
      config,
      timeDimensionsForOrdering,
    );
    return clauses.length > 0 ? `PARTITION BY ${clauses.join(', ')}` : '';
  },

  /**
   * 为半累加指标构建 ORDER BY 子句
   * 基于非可加时间维度排序，使窗口函数能正确选择时点值
   *
   * @param {BaseMeasure} measure
   * @param {NonAdditiveDimensionConfig} config
   * @param {string[]} timeDimensionsForOrdering - 用于 ORDER BY 的时间维度名称列表
   * @returns {string} ORDER BY 子句（如 "ORDER BY ds ASC" 或 "ORDER BY ds DESC"）
   */
  buildSemiAdditiveOrderBy(measure, config, timeDimensionsForOrdering = []) {
    const dimensionPath = this.resolveSemiAdditiveOrderingDimensionPath(measure, config);
    if (!dimensionPath) {
      return '';
    }

    // 同时兼容全限定路径（cube.dim）与裸名（如 BaseMeasure.ts 传入 [config.name]）
    const hasDimension = hasOrderingDimensionKey(timeDimensionsForOrdering, dimensionPath)
      || hasOrderingDimensionKey(timeDimensionsForOrdering, config.name);

    if (!hasDimension) {
      return ''; // 如果没有对应的时间维度列，不添加 ORDER BY
    }

    // 使用 CTE 中的列别名（格式：_dimensionAlias_for_ordering）
    const dimension = this.newDimension(dimensionPath);
    // 获取不带引号的别名
    const unescapedAlias = dimension.unescapedAliasName();
    const columnAlias = this.escapeColumnName(`_${unescapedAlias}_for_ordering`);

    // 根据 windowChoice 决定排序方向：
    // - first/min: 时间升序（ASC），取最早时间的值
    // - last/max: 时间降序（DESC），取最晚时间的值
    const ascendingChoices = ['first', 'min'];
    const descendingChoices = ['last', 'max'];

    const orderDirection = ascendingChoices.includes(config.windowChoice) ? 'ASC' :
                          descendingChoices.includes(config.windowChoice) ? 'DESC' : 'ASC';

    const nullsSuffix = orderDirection === 'ASC' ? ' NULLS FIRST' : ' NULLS LAST';

    return ` ORDER BY ${columnAlias} ${orderDirection}${nullsSuffix}`;
  },

  /**
   * 获取半累加指标使用的非可加时间维度列
   *
   * @param {BaseMeasure} measure
   * @param {NonAdditiveDimensionConfig} config
   * @param {string[]|Set<string>} timeDimensionsForOrdering - 用于 ORDER BY 的时间维度路径/名称列表
   * @returns {string | null} 时间维度列名（带转义）
   */
  getSemiAdditiveTimeDimensionColumn(measure, config, timeDimensionsForOrdering = []) {
    const dimensionPath = this.resolveSemiAdditiveOrderingDimensionPath(measure, config);
    if (!dimensionPath) {
      return null;
    }

    // 同时兼容全限定路径（cube.dim）与裸名（如 BaseMeasure.ts 传入 [config.name]）
    const hasDimension = hasOrderingDimensionKey(timeDimensionsForOrdering, dimensionPath)
      || hasOrderingDimensionKey(timeDimensionsForOrdering, config.name);

    if (!hasDimension) {
      return null;
    }

    // 使用 CTE 中的列别名（格式：_dimensionAlias_for_ordering）
    const dimension = this.newDimension(dimensionPath);
    const unescapedAlias = dimension.unescapedAliasName();
    const columnAlias = this.escapeColumnName(`_${unescapedAlias}_for_ordering`);

    return columnAlias;
  },

  /**
   * 获取半累加指标使用的时间维度别名（不带转义）
   * 用于 BaseMeasure 生成 SQL
   *
   * @param {NonAdditiveDimensionConfig} config
   * @returns {string | null} 维度别名
   */
  getSemiAdditiveTimeDimensionAlias(config) {
    // 从当前查询的 dimensions 中查找匹配的维度
    // 首先尝试解析 config.name 获取 cube 名称
    let cubeName;
    let dimensionName;

    if (config.name.includes('.')) {
      const parts = config.name.split('.');
      cubeName = parts[0];
      dimensionName = parts.slice(1).join('.');
    } else {
      // 如果没有 cube 前缀，从当前查询的 dimensions 中查找
      const dimensions = this.dimensionsForSelect();
      if (dimensions && dimensions.length > 0) {
        cubeName = dimensions[0].cube().name;
        dimensionName = config.name;
      } else {
        return null;
      }
    }

    const dimensionPath = `${cubeName}.${dimensionName}`;

    try {
      const dimension = this.newDimension(dimensionPath);
      return dimension.unescapedAliasName();
    } catch (e) {
      return null;
    }
  },

};
