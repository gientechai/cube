/* eslint-disable no-restricted-syntax */
import { DmQuery } from '../../src/adapter/DmQuery';
import { MysqlQuery } from '../../src/adapter/MysqlQuery';
import { PostgresQuery } from '../../src/adapter/PostgresQuery';
import { prepareJsCompiler } from './PrepareCompiler';

describe('semi-additive cross-model support', () => {
  describe('1:1 same-bucket cross-model semi-additive measures', () => {
    const { compiler, joinGraph, cubeEvaluator } = prepareJsCompiler(`
      cube(\`cube_a\`, {
        sql_table: \`public.tbl_a\`,
        joins: {
          cube_b: {
            relationship: \`one_to_one\`,
            sql: \`\${CUBE}.org_id = \${cube_b}.org_id\`,
          },
          cube_c: {
            relationship: \`one_to_one\`,
            sql: \`\${CUBE}.org_id = \${cube_c}.org_id\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          bal_a: {
            type: 'sum',
            sql: 'bal',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
          bal_a_avg: {
            type: 'sum',
            sql: 'bal',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'avg' },
          },
          ratio_ab: {
            type: 'number',
            sql: \`\${bal_a} / NULLIF(\${cube_b.bal_b}, 0)\`,
          },
        },
      }),

      cube(\`cube_b\`, {
        sql_table: \`public.tbl_b\`,
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          lcpf: { sql: \`\${CUBE}.lcpf\`, type: 'time' },
        },
        measures: {
          bal_b: {
            type: 'sum',
            sql: 'target_bal',
            nonAdditiveDimension: { name: 'lcpf', windowChoice: 'max' },
          },
          bal_b_avg: {
            type: 'sum',
            sql: 'target_bal',
            nonAdditiveDimension: { name: 'lcpf', windowChoice: 'avg' },
          },
        },
      }),

      cube(\`cube_c\`, {
        sql_table: \`public.tbl_c\`,
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          bal_c: {
            type: 'sum',
            sql: 'plan_bal',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
        },
      })
    `);

    beforeAll(async () => {
      await compiler.compile();
    });

    it('projects each model ordering column when time columns have different names (data_dt vs lcpf)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['cube_a.bal_a', 'cube_b.bal_b'],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      expect(sql).toMatch(/"main__cube_a"\.data_dt as "_cube_a__data_dt_for_ordering"/i);
      expect(sql).toMatch(/"main__cube_b"\.lcpf as "_cube_b__lcpf_for_ordering"/i);
      expect(sql).toMatch(/MAX\("_cube_a__data_dt_for_ordering"\)/i);
      expect(sql).toMatch(/MAX\("_cube_b__lcpf_for_ordering"\)/i);
    });

    it('projects both ordering columns when cross-model time columns share the same name (data_dt vs data_dt)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['cube_a.bal_a', 'cube_c.bal_c'],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      expect(sql).toMatch(/"main__cube_a"\.data_dt as "_cube_a__data_dt_for_ordering"/i);
      expect(sql).toMatch(/"main__cube_c"\.data_dt as "_cube_c__data_dt_for_ordering"/i);
      expect(sql).toMatch(/MAX\("_cube_a__data_dt_for_ordering"\)/i);
      expect(sql).toMatch(/MAX\("_cube_c__data_dt_for_ordering"\)/i);
    });

    it('partitions cross-model measure by query time bucket when grouped by month on cube_a.data_dt', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['cube_a.bal_a', 'cube_b.bal_b'],
          timeDimensions: [{ dimension: 'cube_a.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // cube_a 精确命中自身 ordering 列
      expect(sql).toMatch(
        /partition_bounds_\d+_0 AS \(\s*SELECT date_trunc\('month', "_cube_a__data_dt_for_ordering"\)[\s\S]*MAX\("_cube_a__data_dt_for_ordering"\)/i
      );
      // cube_b 异名时间列按查询时间分组列 "cube_a__data_dt_month" 分区，不退化成全局 MAX
      expect(sql).toMatch(
        /partition_bounds_\d+_1 AS \(\s*SELECT "cube_a__data_dt_month" as "__sa_p1_0", MAX\("_cube_b__lcpf_for_ordering"\)[\s\S]*GROUP BY "cube_a__data_dt_month"/i
      );
      expect(sql).not.toMatch(/CROSS JOIN partition_bounds_/i);
    });

    it('supports cross-model calculated measure referencing two semi-additive measures', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['cube_a.ratio_ab'],
          timeDimensions: [{ dimension: 'cube_a.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      expect(sql).toMatch(/"main__cube_a"\.data_dt as "_cube_a__data_dt_for_ordering"/i);
      expect(sql).toMatch(/"main__cube_b"\.lcpf as "_cube_b__lcpf_for_ordering"/i);
      expect(sql).toMatch(/GROUP BY "cube_a__data_dt_month"/i);
    });

    it('supports window path (windowChoice=avg) across models with different time column names', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['cube_a.bal_a_avg', 'cube_b.bal_b_avg'],
          timeDimensions: [{ dimension: 'cube_a.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      expect(sql).toMatch(/windowed_data_\d+ AS/i);
      expect(sql).toMatch(/"main__cube_a"\.data_dt as "_cube_a__data_dt_for_ordering"/i);
      expect(sql).toMatch(/"main__cube_b"\.lcpf as "_cube_b__lcpf_for_ordering"/i);
      expect(sql).toMatch(/OVER \(PARTITION BY date_trunc\('month', "_cube_a__data_dt_for_ordering"\)\)/i);
      expect(sql).toMatch(/OVER \(PARTITION BY "cube_a__data_dt_month"\)/i);
    });
  });

  describe('N:1 split-bucket cross-model semi-additive measures & measureFilter isolation', () => {
    const { compiler, joinGraph, cubeEvaluator } = prepareJsCompiler(`
      cube(\`loan_detail\`, {
        sql_table: \`public.dfzc_loan_detail\`,
        joins: {
          plan_target: {
            relationship: \`many_to_one\`,
            sql: \`\${CUBE}.org_id = \${plan_target}.org_id AND \${CUBE}.stat_year = \${plan_target}.stat_year\`,
          },
          same_col_target: {
            relationship: \`many_to_one\`,
            sql: \`\${CUBE}.org_id = \${same_col_target}.org_id AND \${CUBE}.stat_year = \${same_col_target}.stat_year\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          stat_year: { sql: \`\${CUBE}.stat_year\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          nj_revenue: {
            type: 'sum',
            sql: 'nj_revenue',
            filters: [{ sql: \`\${CUBE}.org_id = '20020000'\` }],
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
        },
      }),

      cube(\`plan_target\`, {
        sql_table: \`public.dfzc_plan\`,
        joins: {
          loan_detail: {
            relationship: \`one_to_many\`,
            sql: \`\${CUBE}.org_id = \${loan_detail}.org_id AND \${CUBE}.stat_year = \${loan_detail}.stat_year\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          stat_year: { sql: \`\${CUBE}.stat_year\`, type: 'string' },
          lcpf: { sql: \`\${CUBE}.lcpf\`, type: 'time' },
        },
        measures: {
          nj_revenue_ndrw_period: {
            type: 'avg',
            sql: 'task_revenue',
            filters: [{ sql: \`\${CUBE}.org_id = '20020000'\` }],
          },
          nj_revenue_ndrw_semi: {
            type: 'sum',
            sql: 'task_revenue',
            filters: [{ sql: \`\${CUBE}.org_id = '20020000'\` }],
            nonAdditiveDimension: { name: 'lcpf', windowChoice: 'max' },
          },
        },
      }),

      cube(\`same_col_target\`, {
        sql_table: \`public.dfzc_plan_same_col\`,
        joins: {
          loan_detail: {
            relationship: \`one_to_many\`,
            sql: \`\${CUBE}.org_id = \${loan_detail}.org_id AND \${CUBE}.stat_year = \${loan_detail}.stat_year\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          stat_year: { sql: \`\${CUBE}.stat_year\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          plan_bal_semi: {
            type: 'sum',
            sql: 'task_revenue',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
        },
      })
    `);

    beforeAll(async () => {
      await compiler.compile();
    });

    it('N:1 with different time column names grouped by month partitions q_1 by query time bucket (no global MAX fallback)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
          timeDimensions: [{ dimension: 'loan_detail.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // q_0 (loan_detail) 按自身 ordering 列截月
      expect(sql).toMatch(/GROUP BY date_trunc\('month', "_loan_detail__data_dt_for_ordering"\)/i);
      // q_1 (plan_target) 按投影出的 "loan_detail__data_dt_month" 分区求 MAX(lcpf)
      expect(sql).toMatch(
        /SELECT "loan_detail__data_dt_month" as "__sa_p0_0", MAX\("_plan_target__lcpf_for_ordering"\)[\s\S]*GROUP BY "loan_detail__data_dt_month"/i
      );
      expect(sql).not.toMatch(/CROSS JOIN partition_bounds_/i);
    });

    it('N:1 with same-named time columns on coarse join partitions q_1 by query time bucket (prevents multi-month double counting)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'same_col_target.plan_bal_semi'],
          timeDimensions: [{ dimension: 'loan_detail.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // q_1 不应对 _same_col_target__data_dt_for_ordering 做 date_trunc（粗粒度 join 下会把多月月末值叠加到单月）
      expect(sql).not.toMatch(/date_trunc\('month', "_same_col_target__data_dt_for_ordering"\)/i);
      expect(sql).toMatch(
        /SELECT "loan_detail__data_dt_month" as "__sa_p0_0", MAX\("_same_col_target__data_dt_for_ordering"\)[\s\S]*GROUP BY "loan_detail__data_dt_month"/i
      );
    });

    it('N:1 with year + month granularities partitions q_1 only by finest granularity (month)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
          timeDimensions: [
            { dimension: 'loan_detail.data_dt', granularity: 'year' },
            { dimension: 'loan_detail.data_dt', granularity: 'month' },
          ],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      const boundsMatch = sql.match(/partition_bounds_\d+_0 AS \([\s\S]*?base_data_\d+[\s\S]*?\)/gi) || [];
      expect(boundsMatch.length).toBe(2);
      expect(boundsMatch[1]).toMatch(
        /SELECT "loan_detail__data_dt_month" as "__sa_p0_0", MAX\("_plan_target__lcpf_for_ordering"\)[\s\S]*GROUP BY "loan_detail__data_dt_month"/i
      );
      expect(boundsMatch[1]).not.toMatch(/"loan_detail__data_dt_year"/i);
    });

    it('N:1 with non-comparable granularities (week + month) retains both in q_1 partition_bounds', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
          timeDimensions: [
            { dimension: 'loan_detail.data_dt', granularity: 'week' },
            { dimension: 'loan_detail.data_dt', granularity: 'month' },
          ],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      const boundsMatch = sql.match(/partition_bounds_\d+_0 AS \([\s\S]*?base_data_\d+[\s\S]*?\)/gi) || [];
      expect(boundsMatch.length).toBe(2);
      expect(boundsMatch[1]).toMatch(/GROUP BY "loan_detail__data_dt_week", "loan_detail__data_dt_month"/i);
    });

    it('N:1 with dateRange-only (no granularity) keeps global boundary without invalid GROUP BY', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
          timeDimensions: [{
            dimension: 'loan_detail.data_dt',
            dateRange: ['2026-01-01', '2026-03-31'],
          }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      expect(sql).toMatch(/MAX\("_loan_detail__data_dt_for_ordering"\)/i);
      expect(sql).toMatch(/MAX\("_plan_target__lcpf_for_ordering"\)/i);
      expect(sql).not.toMatch(/SELECT\s*,/i);
      expect(sql).not.toMatch(/keys"\.null/i);
    });

    it('N:1 + OR measureFilter with regular semi-additive and multiplied period measure does not leak semi-additive CTE into keys+fact bucket', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_period'],
          dimensions: ['loan_detail.org_id'],
          filters: [{
            or: [
              { member: 'loan_detail.nj_revenue', operator: 'measureFilter' },
              { member: 'plan_target.nj_revenue_ndrw_period', operator: 'measureFilter' },
            ],
          }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // 一端 keys+fact 子查询不应引用不存在的 plan_target_key__loan_detail
      const keysIdx = sql.indexOf('AS "keys"');
      expect(keysIdx).toBeGreaterThan(-1);
      // 整个 SQL 不应把 loan_detail 的列投影到 plan_target_key 的 base_data 中
      expect(sql).not.toMatch(/"plan_target_key__loan_detail"\.nj_revenue/i);
      expect(sql).not.toMatch(/"plan_target_key__loan_detail"\.data_dt/i);
      // 一端是时期型指标，不应被拖进第二个 semi-additive CTE（全 SQL 只有 1 套 base_data）
      const baseDataCount = (sql.match(/base_data_\d+\s+AS\s*\(/gi) || []).length;
      expect(baseDataCount).toBe(1);
      // OR measureFilter 条件在各桶 WHERE 中生效：
      // q_0（main 桶，join 裁剪后仅 loan_detail）只应用 loan_detail 分支；
      // q_1（keys+fact 桶）同时含两表，应用完整 OR。
      expect(sql).toMatch(/"main__loan_detail"\.org_id = '20020000'/i);
      expect(sql).toMatch(/"plan_target_key__loan_detail"\.org_id = '20020000'[\s\S]*OR[\s\S]*"plan_target_key__plan_target"\.org_id = '20020000'/i);
    });

    it('N:1 + OR measureFilter with dual semi-additive measures isolates each bucket CTE cleanly', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
          dimensions: ['loan_detail.org_id'],
          filters: [{
            or: [
              { member: 'loan_detail.nj_revenue', operator: 'measureFilter' },
              { member: 'plan_target.nj_revenue_ndrw_semi', operator: 'measureFilter' },
            ],
          }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // 两个独立半累加 CTE 桶，各自只投影自己的 ordering 列与 raw 列
      const baseDataMatches = sql.match(/base_data_\d+\s+AS\s*\([\s\S]*?\)\s*,\s*partition_bounds_/gi) || [];
      expect(baseDataMatches.length).toBe(2);
      // 第一个桶（loan_detail）不误收 plan_target 的 raw/ordering
      expect(baseDataMatches[0]).toMatch(/"_loan_detail__data_dt_for_ordering"/i);
      expect(baseDataMatches[0]).not.toMatch(/_plan_target__nj_revenue_ndrw_semi_raw/i);
      expect(baseDataMatches[0]).not.toMatch(/_plan_target__lcpf_for_ordering/i);
      // 第二个桶（plan_target keys+fact）不误收 loan_detail 的 raw/ordering，无越层表引用
      expect(baseDataMatches[1]).toMatch(/"_plan_target__lcpf_for_ordering"/i);
      expect(baseDataMatches[1]).not.toMatch(/_loan_detail__nj_revenue_raw/i);
      expect(baseDataMatches[1]).not.toMatch(/_loan_detail__data_dt_for_ordering/i);
      expect(baseDataMatches[1]).not.toMatch(/"plan_target_key__loan_detail"\.nj_revenue/i);
      expect(baseDataMatches[1]).not.toMatch(/"plan_target_key__loan_detail"\.data_dt/i);
    });

    it('same-bucket semi-with-filter × non-semi-with-filter aggregates over projected base (no key alias leak)', () => {
      // 回归：同一 keys+fact 桶内「时点+filter」×「非时点+filter」共存时，桶被半可加 CTE 化，
      // 非时点成员的 filter 谓词曾泄漏到聚合层引用 keys 内层别名（*__key__*）→ 丢失FROM子句项。
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['plan_target.nj_revenue_ndrw_period', 'plan_target.nj_revenue_ndrw_semi'],
          dimensions: ['loan_detail.org_id'],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // base_data 投影层完成 filter（CASE WHEN ... THEN task_revenue END as _measure_base）
      expect(sql).toMatch(
        /CASE WHEN \("plan_target_key__plan_target"\.org_id = '20020000'\) THEN "plan_target_key__plan_target"\.task_revenue END as "_plan_target__nj_revenue_ndrw_period_measure_base"/i,
      );
      // 聚合层直接聚合投影列，不再出现 avg(CASE WHEN (key 别名谓词) ...)
      expect(sql).toMatch(/avg\("_plan_target__nj_revenue_ndrw_period_measure_base"\)/i);
      expect(sql).not.toMatch(/avg\(CASE WHEN \("plan_target_key__plan_target"/i);
      // 半可加成员自身不受影响
      expect(sql).toMatch(/"_plan_target__lcpf_for_ordering"/i);
      expect(sql).toMatch(/COALESCE\(SUM\(CASE WHEN "_plan_target__lcpf_for_ordering"/i);
    });

    it('works across MySQL and DM dialects for N:1 cross-model dual semi-additive + OR measureFilter', () => {
      const queryInput = {
        measures: ['loan_detail.nj_revenue', 'plan_target.nj_revenue_ndrw_semi'],
        dimensions: ['loan_detail.org_id'],
        timeDimensions: [{ dimension: 'loan_detail.data_dt', granularity: 'month' }],
        filters: [{
          or: [
            { member: 'loan_detail.nj_revenue', operator: 'measureFilter' },
            { member: 'plan_target.nj_revenue_ndrw_semi', operator: 'measureFilter' },
          ],
        }],
        timezone: 'UTC',
      };

      const [mysqlSql] = new MysqlQuery({ joinGraph, cubeEvaluator, compiler }, queryInput).buildSqlAndParams();
      expect(mysqlSql).toMatch(/`_loan_detail__data_dt_for_ordering`/i);
      expect(mysqlSql).toMatch(/`_plan_target__lcpf_for_ordering`/i);
      expect(mysqlSql).toMatch(/GROUP BY `loan_detail__data_dt_month`/i);
      expect(mysqlSql).not.toMatch(/`plan_target_key__loan_detail`\.nj_revenue/i);

      const [dmSql] = new DmQuery({ joinGraph, cubeEvaluator, compiler }, queryInput).buildSqlAndParams();
      expect(dmSql).toMatch(/"_loan_detail__data_dt_for_ordering"/i);
      expect(dmSql).toMatch(/"_plan_target__lcpf_for_ordering"/i);
      expect(dmSql).toMatch(/GROUP BY "loan_detail__data_dt_month"/i);
      expect(dmSql).not.toMatch(/"plan_target_key__loan_detail"\.nj_revenue/i);
    });
  });

  describe('measures order independence & foreign grouping dims via DISTINCT keys', () => {
    const { compiler, joinGraph, cubeEvaluator } = prepareJsCompiler(`
      cube(\`loan_ledger\`, {
        sql_table: \`public.loan_ledger\`,
        joins: {
          year_target: {
            relationship: \`many_to_one\`,
            sql: \`\${CUBE}.org_id = \${year_target}.org_id AND \${CUBE}.stat_year = \${year_target}.stat_year\`,
          },
        },
        segments: {
          active_only: {
            sql: \`\${CUBE}.is_active = true\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          stat_year: { sql: \`\${CUBE}.stat_year\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          qmdkye: {
            type: 'sum',
            sql: 'bal',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
        },
      }),

      cube(\`year_target\`, {
        sql_table: \`public.ind_budget\`,
        joins: {
          loan_ledger: {
            relationship: \`one_to_many\`,
            sql: \`\${CUBE}.org_id = \${loan_ledger}.org_id AND \${CUBE}.stat_year = \${loan_ledger}.stat_year\`,
          },
        },
        dimensions: {
          id: { sql: \`\${CUBE}.id\`, type: 'number', primary_key: true },
          org_id: { sql: \`\${CUBE}.org_id\`, type: 'string' },
          stat_year: { sql: \`\${CUBE}.stat_year\`, type: 'string' },
          data_dt: { sql: \`\${CUBE}.data_dt\`, type: 'time' },
        },
        measures: {
          qmdkyendrw: {
            type: 'sum',
            sql: 'target_val',
            nonAdditiveDimension: { name: 'data_dt', windowChoice: 'max' },
          },
        },
      })
    `);

    beforeAll(async () => {
      await compiler.compile();
    });

    it('keys subquery is driven by the key cube regardless of measures order (ungrouped)', () => {
      const build = (measures: string[]) => new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        { measures, timezone: 'UTC' },
      ).buildSqlAndParams()[0];

      const loanFirst = build(['loan_ledger.qmdkye', 'year_target.qmdkyendrw']);
      const budgetFirst = build(['year_target.qmdkyendrw', 'loan_ledger.qmdkye']);

      // 两种顺序的 multiplied 桶 keys 均以 year_target（key cube）为驱动表：
      // FROM ind_budget LEFT JOIN loan_ledger，行集 = 全部预算行，不随顺序翻转。
      // （顺序相关时 loan 在前会生成 FROM loan_ledger LEFT JOIN ind_budget。）
      const budgetRootedKeys = (sql: string) => sql.match(
        /FROM public\.ind_budget AS "\w+_key__year_target"\s*\n?LEFT JOIN public\.loan_ledger AS "\w+_key__loan_ledger"/i,
      );
      expect(budgetRootedKeys(loanFirst)).toBeTruthy();
      expect(budgetRootedKeys(budgetFirst)).toBeTruthy();
      // 反向驱动（loan LEFT JOIN budget 作 keys）不得出现
      const loanRootedKeys = /SELECT DISTINCT[\s\S]{0,120}FROM public\.loan_ledger AS "\w+_key__loan_ledger"\s*\n?LEFT JOIN public\.ind_budget AS "\w+_key__year_target"/i;
      expect(loanFirst).not.toMatch(loanRootedKeys);
      expect(budgetFirst).not.toMatch(loanRootedKeys);
    });

    it('grouped by foreign time dim routes the semi bucket through DISTINCT keys (no direct foreign join in base_data)', () => {
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_ledger.qmdkye', 'year_target.qmdkyendrw'],
          timeDimensions: [{ dimension: 'year_target.data_dt', granularity: 'month' }],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // q_0（loan 半累加桶）base_data = (SELECT DISTINCT 分组键, loan.pk) AS keys
      //   LEFT JOIN loan（仅按 PK 回连 loan 表）：
      //   外模型表只出现在 keys 子查询内部（DISTINCT 去重），不参与事实行集 join，
      //   外模型多行（如同年度多条指标行）不再把 loan 行扇出翻倍。
      expect(sql).toMatch(
        /FROM \(SELECT DISTINCT [\s\S]*?\) AS "keys"\s*\n?LEFT JOIN public\.loan_ledger AS "main__loan_ledger" ON "keys"\."loan_ledger__id" = "main__loan_ledger"\.id/i,
      );
      // multiplied 桶（year_target）keys 以 main 桶 cube（loan_ledger）为根，
      // 未匹配预算的 NULL 分组行得以保留
      expect(sql).toMatch(
        /FROM public\.loan_ledger AS "\w+_key__loan_ledger"\s*\n?LEFT JOIN public\.ind_budget AS "\w+_key__year_target"/i,
      );
    });

    it('semi-additive query with a segment compiles valid SQL (no filter-pruning crash)', () => {
      // 回归：segment（BaseSegment，无 measure/dimension 属性）曾让
      // filterEvaluableInJoinTree 无法定位所属 cube 而整体返回 null，
      // 调用方未处理 null → baseWhere(null.concat) TypeError。
      const query = new PostgresQuery(
        { joinGraph, cubeEvaluator, compiler },
        {
          measures: ['loan_ledger.qmdkye', 'year_target.qmdkyendrw'],
          segments: ['loan_ledger.active_only'],
          timezone: 'UTC',
        },
      );

      const [sql] = query.buildSqlAndParams();

      // segment 谓词正常进入 WHERE（base_data / keys 子查询内）
      expect(sql).toMatch(/is_active = true/i);
      // 半累加 CTE 结构完整
      expect(sql).toMatch(/WITH\s+base_data_\d+\s+AS/i);
      expect(sql).toMatch(/partition_bounds_\d+_0 AS/i);
      // 不出现空引用或未定义片段
      expect(sql).not.toMatch(/undefined/i);
      expect(sql).not.toMatch(/null as /i);
    });
  });
});
