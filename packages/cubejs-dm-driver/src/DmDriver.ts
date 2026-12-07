/**
 * DM (Dameng) driver based on official `dmdb` Node.js client.
 */
import { getEnv, assertDataSource } from "@cubejs-backend/shared";
import {
  BaseDriver,
  DriverInterface,
  StreamOptions,
  DownloadQueryResultsOptions,
  DownloadQueryResultsResult,
  TableStructure,
  DriverCapabilities,
  TableColumnQueryResult,
  GenericDataBaseType,
  QueryOptions,
} from "@cubejs-backend/base-driver";
import type { TableQueryResult } from "@cubejs-backend/base-driver/dist/src/driver.interface";
import dmdb from "dmdb";
import { Transform } from "stream";

/**
 * 将单行中的日期、二进制、LOB 等非原始值转为可 JSON 序列化的字符串，避免 API 返回 [object Object] 或 {}。
 * dmdb 可能返回：1) Date/Timestamp；2) Buffer（BINARY/VARBINARY/BLOB）；3) Lob（CLOB/BLOB）；
 * 4) 内部日期数组 [y,m,d,...]。
 */
function normalizeRow<T extends Record<string, unknown>>(row: T): T {
  const out = { ...row } as T;
  for (const key of Object.keys(out)) {
    const v = out[key];
    if (v === null || v === undefined) continue;
    const normalized = normalizeValue(v);
    if (normalized !== undefined) (out as Record<string, unknown>)[key] = normalized;
  }
  return out;
}

function normalizeValue(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  // Date、Timestamp（继承 Date）或任何带 getTime 的类日期对象
  if (typeof v === "object" && v !== null && typeof (v as { getTime?: () => number }).getTime === "function") {
    try {
      return new Date((v as Date).getTime()).toISOString();
    } catch {
      return String(v);
    }
  }
  // dmdb 内部日期数组：[year, month(1-based), day, hour, min, sec, nano?, tz?]
  if (Array.isArray(v) && v.length >= 3 && v.every((x) => typeof x === "number")) {
    try {
      const [y, m, d, h = 0, min = 0, sec = 0] = v;
      const date = new Date(Date.UTC(y, (m as number) - 1, d, h, min, sec));
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    } catch {
      // ignore
    }
  }
  // 二进制类型（BINARY/VARBINARY/BLOB）统一转为十六进制字符串，
  // 与 dmdb fetchAsString: BUFFER 的字符串表示保持一致。
  if (Buffer.isBuffer(v)) {
    return v.toString("hex");
  }
  // dmdb Lob 兜底：正常情况下 fetchAsString/fetchAsBuffer 已在转换层处理 CLOB/BLOB，
  // 若仍拿到 Lob（Duplex，带 getData 方法），从 iLob.data / data 中取出大字段内容。
  if (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { getData?: () => Promise<string | Buffer> }).getData === "function"
  ) {
    const lob = v as { data?: unknown; iLob?: { data?: unknown } };
    const lobData = lob.iLob?.data ?? lob.data;
    if (typeof lobData === "string") return lobData;
    if (Buffer.isBuffer(lobData)) return lobData.toString("hex");
  }
  // 普通对象：序列化结果为 {}（空 JSON 对象等）时返回 JSON 文本，避免变成 "[object Object]"
  if (typeof v === "object" && !Array.isArray(v) && !Buffer.isBuffer(v)) {
    try {
      const s = JSON.stringify(v);
      if (s === "{}") return s;
    } catch {
      return String(v);
    }
  }
  return undefined;
}

/**
 * 向 dmdb 的全局类型选项（fetchAsString / fetchAsBuffer）追加类型，
 * 保留使用方已经设置的值。
 */
function mergeDmdbGlobalTypes(
  dmDb: Record<string, unknown>,
  option: "fetchAsString" | "fetchAsBuffer",
  types: Array<number | undefined>
): void {
  const current = dmDb[option];
  let merged: number[] = [];
  if (Array.isArray(current)) {
    merged = [...(current as number[])];
  } else if (current != null) {
    merged = [current as number];
  }
  for (const type of types) {
    if (typeof type !== "undefined" && !merged.includes(type)) {
      merged.push(type);
    }
  }
  dmDb[option] = merged;
}

export type DmDriverConfiguration = {
  /**
   * Marks driver as read-only (used by Cube for some optimizations).
   */
  readOnly?: boolean;

  /**
   * Native DM connection string.
   * Example: dm://SYSDBA:sysDBA*00@localhost:5236?schema=SYSDBA
   */
  connectString?: string;

  /**
   * DM pool options (see official docs).
   */
  poolMin?: number;
  poolMax?: number;

  // Allow additional dmdb-specific options to be passed through.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
};

const GenericTypeToDm: Record<GenericDataBaseType, string> = {
  boolean: "NUMBER(1)",
  string: "VARCHAR(255)",
  text: "VARCHAR(255)",
  int: "INTEGER",
  bigint: "BIGINT",
  decimal: "DECIMAL(38,10)",
  double: "DOUBLE",
  time: "TIME",
  date: "DATE",
  timestamp: "TIMESTAMP",
  uuid: "VARCHAR(36)",
};

const DmToGenericType: Record<string, GenericDataBaseType> = {
  boolean: "boolean",
  bit: "boolean",
  number: "decimal",
  numeric: "decimal",
  decimal: "decimal",
  integer: "int",
  int: "int",
  smallint: "int",
  tinyint: "int",
  bigint: "bigint",
  float: "float",
  double: "double",
  real: "double",
  char: "text",
  nchar: "text",
  varchar: "text",
  varchar2: "text",
  nvarchar2: "text",
  clob: "text",
  text: "text",
  blob: "string",
  // 二进制列在结果集中已统一转为十六进制字符串
  binary: "string",
  varbinary: "string",
  image: "string",
  date: "date",
  timestamp: "timestamp",
};

type DmPool = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getConnection: () => Promise<any>;
  close: () => Promise<void>;
};

/**
 * DM driver class.
 */
export class DmDriver extends BaseDriver implements DriverInterface {
  /**
   * Returns default concurrency value.
   */
  public static getDefaultConcurrency(): number {
    return 2;
  }

  /**
   * List of environment variables used by this driver.
   * Note: returned names are unprefixed, Cube will map them to CUBEJS_DB_*.
   */
  public static driverEnvVariables() {
    return [
      "CUBEJS_DB_HOST",
      "CUBEJS_DB_NAME",
      "CUBEJS_DB_PORT",
      "CUBEJS_DB_USER",
      "CUBEJS_DB_PASS",
    ];
  }

  private readonly config: DmDriverConfiguration;

  private poolPromise?: Promise<DmPool>;

  /**
   * Class constructor.
   */
  public constructor(
    config: DmDriverConfiguration & {
      /**
       * Data source name.
       */
      dataSource?: string;

      /**
       * Max pool size value for the [cube]<-->[db] pool.
       */
      maxPoolSize?: number;

      /**
       * Time to wait for a response from a connection after validation
       * request before determining it as not valid. Default - 10000 ms.
       */
      testConnectionTimeout?: number;
    } = {}
  ) {
    super({
      testConnectionTimeout: config.testConnectionTimeout,
    });

    const dataSource = config.dataSource ?? 'default';
    const host = config.host ?? (getEnv as any)('dbHost', { dataSource });
    const port = config.port ?? (getEnv as any)('dbPort', { dataSource });
    const user = config.user ?? (getEnv as any)('dbUser', { dataSource });
    const password = config.password ?? (getEnv as any)('dbPass', { dataSource });
    const dbName = config.database ?? (getEnv as any)('dbName', { dataSource });

    // Default schema: prefer dbName, fall back to user.
    const schema = dbName || user;

    const defaultConnectString =
      host && port && user && password
        ? `dm://${encodeURIComponent(user)}:${encodeURIComponent(
            password
          )}@${host}:${port}?schema=${schema}`
        : undefined;

    this.config = {
      readOnly: true,
      poolMin: 0,
      poolMax:
        config.maxPoolSize ||
        (getEnv as any)("dbMaxPoolSize") || config.maxPoolSize ||
        8,
      connectString: config.connectString || defaultConnectString,
      ...config,
    };

    // Configure global dmdb options where appropriate.
    // Use objects for rows by default to match other drivers.
    // eslint-disable-next-line no-param-reassign
    (dmdb as any).outFormat = (dmdb as any).OUT_FORMAT_OBJECT;
    // 大字段/二进制/日期统一返回可 JSON 序列化的值（达梦文档：fetchAsString 支持 DATE、NUMBER、BUFFER、CLOB；
    // fetchAsBuffer 支持 BLOB）。默认行为会导致：
    // - DATE/TIMESTAMP 返回 Date 对象，JSON 序列化得到 {}；
    // - CLOB/TEXT 返回 dmdb.Lob（Duplex 流）对象，会被兜底成 "[object Object]"；
    // - BINARY/VARBINARY 返回 Buffer，BLOB 返回 Lob，同样无法直接序列化。
    const dmDb = dmdb as any;
    mergeDmdbGlobalTypes(dmDb, "fetchAsString", [
      dmDb.DATE,
      dmDb.TIMESTAMP,
      dmDb.CLOB,
      dmDb.BUFFER,
    ]);
    mergeDmdbGlobalTypes(dmDb, "fetchAsBuffer", [dmDb.BLOB]);
    // JSON/JSONB 默认会被 dmdb 解析成 JS 对象（parseJson 默认 true），
    // 上层取值/序列化时容易变成 "[object Object]"；这里改为返回原始 JSON 文本。
    dmDb.parseJson = false;
  }

  private async getPool(): Promise<DmPool> {
    if (!this.poolPromise) {
      if (!this.config.connectString) {
        throw new Error("DM driver: connectString is not defined");
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const poolAttrs: any = {
        connectString: this.config.connectString,
        poolMin: this.config.poolMin,
        poolMax: this.config.poolMax,
      };

      // dmdb.createPool returns a Promise<Pool>
      this.poolPromise = (dmdb as any).createPool(poolAttrs);
    }
    return this.poolPromise!;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async getConnection(): Promise<any> {
    const pool = await this.getPool();
    return pool.getConnection();
  }

  public async testConnection(): Promise<void> {
    const conn = await this.getConnection();

    try {
      // Simple heartbeat query; DM is compatible with SELECT 1.
      await conn.execute("SELECT 1");
    } finally {
      await conn.close();
    }
  }

  public async query<R = unknown>(
    query: string,
    values: unknown[] = [],
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options?: QueryOptions
  ): Promise<R[]> {
    const conn = await this.getConnection();

    try {
      const bindParams = (values || []).map((v) => ({ val: v }));
      const result = await conn.execute(query, bindParams);
      const rows = (result && result.rows) || [];
      return rows.map((r: Record<string, unknown>) => normalizeRow(r)) as R[];
    } finally {
      await conn.close();
    }
  }

  public async stream(
    query: string,
    values: unknown[],
    { highWaterMark }: StreamOptions
  ) {
    const conn = await this.getConnection();

    try {
      const bindParams = (values || []).map((v) => ({ val: v }));
      const stream = conn.queryStream(query, bindParams, {
        outFormat: (dmdb as any).OUT_FORMAT_OBJECT,
        highWaterMark,
      });

      // 规范化每行中的日期等对象，避免 API 返回 [object Object] 或 {}
      const normalizeStream = new Transform({
        objectMode: true,
        transform(chunk: Record<string, unknown>, _enc, cb) {
          try {
            cb(null, normalizeRow(chunk));
          } catch (e) {
            cb(e as Error, undefined);
          }
        },
      });
      stream.pipe(normalizeStream);

      const fields: TableStructure = await new Promise((resolve, reject) => {
        stream.on("metadata", (metadata: any[]) => {
          resolve(this.mapFields(metadata));
        });
        stream.on("error", (err: Error) => {
          reject(err);
        });
      });

      return {
        rowStream: normalizeStream,
        types: fields,
        release: async () => {
          normalizeStream.destroy();
          stream.destroy();
          await conn.close();
        },
      };
    } catch (e) {
      await conn.close();
      throw e;
    }
  }

  private mapFields(metadata: any[]): TableStructure {
    return metadata.map((column) => {
      const dbTypeName = (column.dbTypeName || column.dbType || "").toString();

      return {
        name: column.name,
        type: this.toGenericType(dbTypeName, column.precision, column.scale),
      };
    });
  }

  public param(paramIndex: number): string {
    // DM uses Oracle-style positional binds: :1, :2, ...
    return `:${paramIndex + 1}`;
  }

  public override async tableColumnTypes(
    table: string
  ): Promise<TableStructure> {
    const [schema, name] = table.split(".");
    const owner = (schema || "").toUpperCase();
    const tableName = (name || "").toUpperCase();

    const columns = await this.query<TableColumnQueryResult>(
      `SELECT
         tc.COLUMN_NAME as ${this.quoteIdentifier("column_name")},
         tc.TABLE_NAME as ${this.quoteIdentifier("table_name")},
         tc.OWNER as ${this.quoteIdentifier("table_schema")},
         tc.DATA_TYPE as ${this.quoteIdentifier("data_type")},
         tc.DATA_PRECISION as ${this.quoteIdentifier("numeric_precision")},
         tc.DATA_SCALE as ${this.quoteIdentifier("numeric_scale")}
       FROM ALL_TAB_COLUMNS tc
       WHERE tc.TABLE_NAME = ${this.param(0)}
         AND tc.OWNER = ${this.param(1)}`,
      [tableName, owner]
    );

    return columns.map((c) => ({
      name: c.column_name,
      type: this.toGenericType(
        c.data_type,
        c.numeric_precision,
        c.numeric_scale
      ),
    }));
  }

  public getTablesQuery(schemaName: string): Promise<TableQueryResult[]> {
    const owner = schemaName.toUpperCase();

    return this.query<TableQueryResult>(
      `SELECT
         t.TABLE_NAME
       FROM ALL_TABLES t
       WHERE t.OWNER = ${this.param(0)}`,
      [owner]
    );
  }

  public async createSchemaIfNotExists(schemaName: string): Promise<void> {
    const owner = schemaName.toUpperCase();

    const schemas = await this.query(
      `SELECT USERNAME
       FROM ALL_USERS
       WHERE USERNAME = ${this.param(0)}`,
      [owner]
    );

    if (schemas.length === 0) {
      // DM is largely Oracle-compatible and supports CREATE SCHEMA.
      await this.query(`CREATE SCHEMA ${owner}`, []);
    }
  }

  public informationSchemaQuery(): string {
    return `
      SELECT
        tc.COLUMN_NAME as ${this.quoteIdentifier("column_name")},
        tc.TABLE_NAME as ${this.quoteIdentifier("table_name")},
        tc.OWNER as ${this.quoteIdentifier("table_schema")},
        tc.DATA_TYPE as ${this.quoteIdentifier("data_type")}
      FROM ALL_TAB_COLUMNS tc
      WHERE tc.OWNER NOT IN ('SYS', 'SYSTEM')
    `;
  }

  public async downloadQueryResults(
    query: string,
    values: unknown[],
    options: DownloadQueryResultsOptions
  ): Promise<DownloadQueryResultsResult> {
    if (options?.streamImport) {
      // Delegate to streaming implementation when bulk-loading into pre-aggregations.
      return this.stream(query, values, options);
    }

    return super.downloadQueryResults(query, values, options);
  }

  protected override fromGenericType(columnType: GenericDataBaseType): string {
    return GenericTypeToDm[columnType] || super.fromGenericType(columnType);
  }

  protected override toGenericType(
    columnType: string,
    precision?: number | null,
    scale?: number | null
  ): GenericDataBaseType {
    const lower = columnType.toLowerCase();
    return (DmToGenericType[lower] ||
      DmToGenericType[lower.split("(")[0]] ||
      super.toGenericType(columnType, precision, scale)) as GenericDataBaseType;
  }

  public readOnly(): boolean {
    return !!this.config.readOnly;
  }

  public wrapQueryWithLimit(query: { query: string; limit: number }) {
    // DM is Oracle-compatible; use ROWNUM for limiting rows.
    query.query = `SELECT * FROM (${query.query}) t WHERE ROWNUM <= ${query.limit}`;
  }

  public capabilities(): DriverCapabilities {
    return {
      incrementalSchemaLoading: true,
    };
  }

  public async release() {
    if (this.poolPromise) {
      const pool = await this.poolPromise;
      await pool.close();
      this.poolPromise = undefined;
    }
  }
}
