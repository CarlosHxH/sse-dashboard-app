import { DatabaseSync } from 'node:sqlite';

// Erro de dados inválidos vindos do chamador (coluna inexistente, payload vazio etc.)
// Permite que a camada HTTP responda 400 em vez de 500.
export class ORMValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ORMValidationError';
  }
}

class ColumnBuilder {
  constructor(type) {
    this.type = type;
    this.modifiers = [];
    this.fkReference = null;
  }

  PRIMARY() { this.modifiers.push('PRIMARY KEY'); return this; }
  SERIAL() { this.modifiers.push('PRIMARY KEY AUTOINCREMENT'); return this; }
  NOT_NULL() { this.modifiers.push('NOT NULL'); return this; }
  UNIQUE() { this.modifiers.push('UNIQUE'); return this; }
  
  DEFAULT(value) {
    if (typeof value === 'number') {
      this.modifiers.push(`DEFAULT ${value}`);
    } else if (['CURRENT_TIMESTAMP', 'NULL', 'TRUE', 'FALSE'].includes(String(value).toUpperCase())) {
      this.modifiers.push(`DEFAULT ${value}`);
    } else {
      // Escapa aspas simples simples para evitar quebras de sintaxe
      const escaped = String(value).replace(/'/g, "''");
      this.modifiers.push(`DEFAULT '${escaped}'`);
    }
    return this;
  }

  REFERENCES(targetTable, targetColumn = 'id', onDelete = 'CASCADE') {
    // Sanitização básica de identificadores de tabela/coluna
    const sanitize = (str) => str.replace(/[^a-zA-Z0-9_]/g, '');
    const allowedActions = ['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT', 'NO ACTION'];
    const action = String(onDelete).toUpperCase();
    if (!allowedActions.includes(action)) {
      throw new Error(`ON DELETE inválido: "${onDelete}". Use: ${allowedActions.join(', ')}`);
    }
    this.fkReference = { table: sanitize(targetTable), column: sanitize(targetColumn), onDelete: action };
    return this;
  }

  build(columnName) {
    let sqlType = this.type;
    if (sqlType === 'STRING') sqlType = 'TEXT';
    if (sqlType === 'FLOAT') sqlType = 'REAL';

    const colDef = `${columnName} ${sqlType} ${this.modifiers.join(' ')}`.trim();
    return {
      definition: colDef,
      foreignKey: this.fkReference
        ? `FOREIGN KEY(${columnName}) REFERENCES ${this.fkReference.table}(${this.fkReference.column}) ON DELETE ${this.fkReference.onDelete}`
        : null
    };
  }
}

class DBTypes {
  static INTEGER() { return new ColumnBuilder('INTEGER'); }
  static STRING() { return new ColumnBuilder('STRING'); }
  static FLOAT() { return new ColumnBuilder('FLOAT'); }
  static BOOLEAN() { return new ColumnBuilder('BOOLEAN'); }
  static DATETIME() { return new ColumnBuilder('DATETIME'); }
}

export class DB extends DBTypes {
  static db = null;
  
  // Propriedades instanciadas em tempo de execução via herança de classe (this.table / this.schema)
  static _tablesConfig = new Map();
  static _txDepth = 0;

  static setup(database = 'database.db') {
    DB.db = new DatabaseSync(database);
    DB.db.exec('PRAGMA foreign_keys = ON;');
  }

  static _ensureConnection() {
    if (!DB.db) {
      throw new Error("Conexão com o Banco de Dados não iniciada. Execute DB.setup()!");
    }
  }

  // Resolve o schema e a tabela baseado na classe que invocou o método (evita conflitos estáticos).
  // A chave é a própria classe (this), não o nome — classes homônimas não colidem.
  static get _cfg() {
    if (!DB._tablesConfig.has(this)) {
      DB._tablesConfig.set(this, { tableName: '', schema: {} });
    }
    return DB._tablesConfig.get(this);
  }

  static get table() { return this._cfg.tableName; }
  static get schema() { return this._cfg.schema; }

  // ==========================================
  // TRANSAÇÕES
  // ==========================================
  static transaction(fn) {
    this._ensureConnection();
    // Transações aninhadas usam SAVEPOINT (BEGIN dentro de BEGIN é erro no SQLite)
    const isNested = DB._txDepth > 0;
    const savepoint = `sp_tx_${DB._txDepth}`;
    DB.db.exec(isNested ? `SAVEPOINT ${savepoint};` : 'BEGIN TRANSACTION;');
    DB._txDepth++;
    try {
      const result = fn();
      if (result instanceof Promise) {
        throw new Error('transaction() não suporta funções async: o COMMIT executaria antes do término da Promise.');
      }
      DB._txDepth--;
      DB.db.exec(isNested ? `RELEASE ${savepoint};` : 'COMMIT;');
      return result;
    } catch (error) {
      DB._txDepth--;
      DB.db.exec(isNested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint};` : 'ROLLBACK;');
      throw error;
    }
  }

  // ==========================================
  // ESTRUTURA (DDL)
  // ==========================================
  static up(tableName, schema) {
    this._ensureConnection();
    const sanitize = (str) => str.replace(/[^a-zA-Z0-9_]/g, '');
    
    this._cfg.tableName = sanitize(tableName);
    this._cfg.schema = schema;

    const columnParts = [];
    const fkParts = [];
    
    for (const [columnName, builder] of Object.entries(schema)) {
      const sanitizedColName = sanitize(columnName);
      if (builder instanceof ColumnBuilder) {
        const { definition, foreignKey } = builder.build(sanitizedColName);
        columnParts.push(definition);
        if (foreignKey) fkParts.push(foreignKey);
      } else {
        columnParts.push(`${sanitizedColName} TEXT`);
      }
    }

    const query = `
      CREATE TABLE IF NOT EXISTS ${this.table} (
        ${[...columnParts, ...fkParts].join(',\n        ')}
      )
    `;
    DB.db.exec(query);
    this._migrateNewColumns(schema, sanitize);
    return this;
  }

  // Migração leve: adiciona ao banco colunas que existem no schema mas não na
  // tabela (CREATE TABLE IF NOT EXISTS não altera tabelas já criadas).
  static _migrateNewColumns(schema, sanitize) {
    const existing = new Set(
      DB.db.prepare(`PRAGMA table_info(${this.table})`).all().map(col => col.name)
    );

    for (const [columnName, builder] of Object.entries(schema)) {
      const colName = sanitize(columnName);
      if (existing.has(colName)) continue;

      const { definition } = builder instanceof ColumnBuilder
        ? builder.build(colName)
        : { definition: `${colName} TEXT` };

      // ALTER TABLE ADD COLUMN não suporta PRIMARY KEY nem UNIQUE no SQLite
      if (/PRIMARY KEY|UNIQUE/.test(definition)) {
        throw new Error(
          `Coluna nova "${colName}" em "${this.table}" tem PRIMARY KEY/UNIQUE e não pode ser adicionada via ALTER TABLE. Migre manualmente.`
        );
      }
      DB.db.exec(`ALTER TABLE ${this.table} ADD COLUMN ${definition}`);
    }
  }

  static down() {
    this._ensureConnection();
    if (!this.table) throw new Error("Nenhuma tabela definida para esta classe.");
    DB.db.exec(`DROP TABLE IF EXISTS ${this.table};`);
    return this;
  }

  // ==========================================
  // CONVERSÃO DE TIPOS (HYDRATION / DEHYDRATION)
  // ==========================================
  static _dehydrate(data) {
    if (!data) return data;
    const output = { ...data };
    for (const key in output) {
      const fieldSchema = this.schema[key];
      if (!fieldSchema) continue;

      if (fieldSchema.type === 'BOOLEAN' && typeof output[key] === 'boolean') {
        output[key] = output[key] ? 1 : 0;
      }
      if (fieldSchema.type === 'DATETIME' && output[key] instanceof Date) {
        output[key] = output[key].toISOString();
      }
    }
    return output;
  }

  static _hydrate(row) {
    if (!row) return null;
    const output = { ...row };
    
    for (const key in output) {
      const fieldSchema = this.schema[key];
      if (!fieldSchema) continue;

      if (fieldSchema.type === 'BOOLEAN' && output[key] !== null) {
        output[key] = output[key] === 1 || output[key] === 'TRUE';
      }
      if (fieldSchema.type === 'DATETIME' && output[key] !== null) {
        output[key] = new Date(output[key]);
      }
    }
    return output;
  }

  // Valida nomes de coluna contra o schema — impede SQL injection via chaves
  // de objetos (ex.: Model.insert(req.body)) e acusa typos com erro claro.
  static _assertColumns(keys) {
    const schemaKeys = Object.keys(this.schema);
    if (schemaKeys.length === 0) return; // schema não registrado nesta execução (up() não chamado)
    const valid = new Set(schemaKeys);
    for (const key of keys) {
      if (!valid.has(key)) {
        throw new ORMValidationError(`Coluna desconhecida em "${this.table || this.name}": ${key}`);
      }
    }
  }

  static _triggerHook(hookName, data, conditions = null) {
    if (typeof this[hookName] === 'function') {
      this[hookName](data, conditions);
    }
  }

  // ==========================================
  // ESCRITA (DML)
  // ==========================================
  static _insertRaw(data) {
    this._ensureConnection();
    this._triggerHook('beforeCreate', data);

    const readyData = this._dehydrate(data);
    const keys = Object.keys(readyData);
    if (keys.length === 0) throw new ORMValidationError("Dados para inserção vazios.");
    this._assertColumns(keys);
    const placeholders = keys.map(() => '?').join(', ');

    const stmt = DB.db.prepare(`INSERT INTO ${this.table} (${keys.join(', ')}) VALUES (${placeholders})`);
    return stmt.run(...Object.values(readyData));
  }

  static insert(data) {
    const result = this._insertRaw(data);
    this._triggerHook('afterCreate', data);
    return result;
  }

  static create(data) {
    const res = this._insertRaw(data);
    const stmt = DB.db.prepare(`SELECT * FROM ${this.table} WHERE rowid = ?`);
    const record = this._hydrate(stmt.get(res.lastInsertRowid));
    // afterCreate recebe o registro completo (com id gerado e defaults aplicados)
    this._triggerHook('afterCreate', record);
    return record;
  }

  // INSERT ... ON CONFLICT DO UPDATE. conflictColumns deve ter índice único/PK.
  static upsert(data, conflictColumns = ['id']) {
    this._ensureConnection();

    const readyData = this._dehydrate(data);
    const keys = Object.keys(readyData);
    if (keys.length === 0) throw new ORMValidationError("Dados para upsert vazios.");
    this._assertColumns(keys);
    this._assertColumns(conflictColumns);

    const placeholders = keys.map(() => '?').join(', ');
    const updates = keys
      .filter(key => !conflictColumns.includes(key))
      .map(key => `${key} = excluded.${key}`);
    const conflictAction = updates.length > 0 ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING';

    const stmt = DB.db.prepare(
      `INSERT INTO ${this.table} (${keys.join(', ')}) VALUES (${placeholders})
       ON CONFLICT(${conflictColumns.join(', ')}) ${conflictAction}`
    );
    return stmt.run(...Object.values(readyData));
  }

  static update(data, conditions = {}) {
    this._ensureConnection();
    const dataKeys = Object.keys(data);
    const condKeys = Object.keys(conditions);

    if (dataKeys.length === 0) throw new ORMValidationError("Dados para atualização vazios.");
    if (condKeys.length === 0) throw new Error("Evitando UPDATE sem WHERE!");

    // Correção: O beforeUpdate agora recebe os dados mutáveis e os critérios de busca
    this._triggerHook('beforeUpdate', data, conditions);

    const readyData = this._dehydrate(data);
    const readyConditions = this._dehydrate(conditions);

    this._assertColumns(Object.keys(readyData));
    const setClause = Object.keys(readyData).map(key => `${key} = ?`).join(', ');
    const { whereClause, values: whereValues } = this._buildWhere(readyConditions);

    const stmt = DB.db.prepare(`UPDATE ${this.table} SET ${setClause} WHERE ${whereClause}`);
    const result = stmt.run(...Object.values(readyData), ...whereValues);

    this._triggerHook('afterUpdate', data, conditions);
    return result;
  }

  static delete(conditions = {}) {
    this._ensureConnection();
    const readyConditions = this._dehydrate(conditions);
    const { whereClause, values } = this._buildWhere(readyConditions);

    if (!whereClause) throw new Error("Evitando DELETE sem WHERE! Use truncate().");

    const stmt = DB.db.prepare(`DELETE FROM ${this.table} WHERE ${whereClause}`);
    return stmt.run(...values);
  }

  static truncate() {
    this._ensureConnection();
    DB.db.exec(`DELETE FROM ${this.table};`);
    DB.db.exec(`DELETE FROM sqlite_sequence WHERE name = '${this.table}';`);
    return true;
  }

  // ==========================================
  // AUXILIAR: WHERE BUILDER
  // ==========================================
  static _buildWhere(conditions) {
    const keys = Object.keys(conditions);
    if (keys.length === 0) return { whereClause: '', values: [] };

    this._assertColumns(keys);

    const clauses = [];
    const values = [];

    for (const key of keys) {
      const val = conditions[key];

      if (val === null) {
        // "col = NULL" nunca casa em SQL; o correto é IS NULL
        clauses.push(`${key} IS NULL`);
      } else if (val instanceof Date) {
        clauses.push(`${key} = ?`);
        values.push(val.toISOString());
      } else if (typeof val === 'object' && !Array.isArray(val)) {
        // Objeto de operadores: { '>=': 18, '<=': 65 } gera uma cláusula por operador
        for (const [operator, raw] of Object.entries(val)) {
          // Proteção contra injeção nos operadores SQL
          const upperOp = operator.toUpperCase();
          const safeOperator = ['=', '!=', '<', '>', '<=', '>=', 'LIKE', 'IN'].includes(upperOp) ? upperOp : '=';
          let rawValue = raw;

          if (rawValue instanceof Date) rawValue = rawValue.toISOString();
          if (typeof rawValue === 'boolean') rawValue = rawValue ? 1 : 0;

          if (safeOperator === 'IN') {
            if (!Array.isArray(rawValue)) throw new ORMValidationError(`Operador IN em "${key}" exige um array.`);
            clauses.push(`${key} IN (${rawValue.map(() => '?').join(', ')})`);
            values.push(...rawValue);
          } else {
            clauses.push(`${key} ${safeOperator} ?`);
            values.push(rawValue);
          }
        }
      } else {
        clauses.push(`${key} = ?`);
        values.push(val);
      }
    }

    return { whereClause: clauses.join(' AND '), values };
  }

  // ==========================================
  // LEITURA (DQL)
  // ==========================================
  static find(conditions = {}, options = {}) {
    this._ensureConnection();
    
    const readyConditions = this._dehydrate(conditions);
    const { whereClause, values } = this._buildWhere(readyConditions);
    let query = `SELECT * FROM ${this.table}`;

    if (whereClause) query += ` WHERE ${whereClause}`;

    // Sanitização estrita contra SQL Injection nos modificadores manuais de strings
    if (options.orderBy) {
      const safeOrder = options.orderBy.replace(/[^a-zA-Z0-9_, ]/g, '');
      query += ` ORDER BY ${safeOrder}`;
    }
    if (options.limit !== undefined) query += ` LIMIT ${Number(options.limit)}`;
    if (options.offset !== undefined) query += ` OFFSET ${Number(options.offset)}`;

    return DB.db.prepare(query).all(...values).map(row => this._hydrate(row));
  }

  static findOne(conditions = {}) {
    return this.find(conditions, { limit: 1 })[0] || null;
  }

  // ==========================================
  // AUXILIARES DE AGREGAÇÃO
  // ==========================================
  static count(conditions = {}) {
    this._ensureConnection();
    const { whereClause, values } = this._buildWhere(this._dehydrate(conditions));
    
    let query = `SELECT COUNT(*) as total FROM ${this.table}`;
    if (whereClause) query += ` WHERE ${whereClause}`;

    const res = DB.db.prepare(query).get(...values);
    return res ? res.total : 0;
  }

  static sum(column, conditions = {}) {
    this._ensureConnection();
    const { whereClause, values } = this._buildWhere(this._dehydrate(conditions));
    const safeCol = column.replace(/[^a-zA-Z0-9_]/g, '');
    
    let query = `SELECT SUM(${safeCol}) as total FROM ${this.table}`;
    if (whereClause) query += ` WHERE ${whereClause}`;

    const res = DB.db.prepare(query).get(...values);
    return res && res.total !== null ? res.total : 0;
  }

  static exists(conditions = {}) {
    this._ensureConnection();
    const { whereClause, values } = this._buildWhere(this._dehydrate(conditions));
    
    let query = `SELECT 1 FROM ${this.table}`;
    if (whereClause) query += ` WHERE ${whereClause}`;
    query += ' LIMIT 1';

    return !!DB.db.prepare(query).get(...values);
  }
}