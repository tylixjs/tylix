import { loadRelations } from "../model/relations.js";

/**
 * Fluent query builder returned by Model.query(). Accumulates a
 * structured descriptor and only hits the database when a terminal
 * method (get/first/count/pluck/exists) is called.
 */
export class QueryBuilder {
  constructor(ModelClass) {
    this.ModelClass = ModelClass;
    this.wheres = [];
    this.orders = [];
    this.limitValue = undefined;
    this.offsetValue = undefined;
    this.columns = undefined;
    this.eager = [];
  }

  // Relations to load with the rows, each in one query (relations.js):
  //   await Post.query().with("author", "comments.author").get()
  with(...relations) {
    this.eager.push(...relations.flat());
    return this;
  }

  // Only these columns: select("id", "title"). Default: every column.
  select(...columns) {
    const list = columns.flat();
    this.columns = list.length > 0 ? list : undefined;
    return this;
  }

  // where("status", "active")        status = 'active'
  // where("age", ">", 18)            age > 18
  // where("deleted_at", null)        deleted_at IS NULL
  // where("id", "IN", [1, 2, 3])     same as whereIn("id", [1, 2, 3])
  where(field, operatorOrValue, maybeValue) {
    const hasExplicitOperator = maybeValue !== undefined;
    const operator = hasExplicitOperator ? operatorOrValue : "=";
    const value = hasExplicitOperator ? maybeValue : operatorOrValue;

    this.wheres.push({ field, operator, value });
    return this;
  }

  // deleted_at IS NULL
  whereNull(field) {
    this.wheres.push({ field, operator: "IS NULL", value: null });
    return this;
  }

  // deleted_at IS NOT NULL
  whereNotNull(field) {
    this.wheres.push({ field, operator: "IS NOT NULL", value: null });
    return this;
  }

  // id IN (1, 2, 3). An empty array matches nothing.
  whereIn(field, values) {
    if (!Array.isArray(values)) {
      throw new Error("whereIn() needs an array of values.");
    }
    this.wheres.push({ field, operator: "IN", value: [...values] });
    return this;
  }

  // id NOT IN (1, 2, 3). An empty array excludes nothing.
  whereNotIn(field, values) {
    if (!Array.isArray(values)) {
      throw new Error("whereNotIn() needs an array of values.");
    }
    this.wheres.push({ field, operator: "NOT IN", value: [...values] });
    return this;
  }

  orderBy(field, direction = "ASC") {
    const normalized = direction.toUpperCase();
    if (normalized !== "ASC" && normalized !== "DESC") {
      throw new Error(`orderBy direction must be "ASC" or "DESC", got "${direction}"`);
    }
    this.orders.push({ field, direction: normalized });
    return this;
  }

  // Newest first (by created_at unless another column is given).
  latest(column = "created_at") {
    return this.orderBy(column, "DESC");
  }

  // Oldest first (by created_at unless another column is given).
  oldest(column = "created_at") {
    return this.orderBy(column, "ASC");
  }

  limit(value) {
    this.limitValue = value;
    return this;
  }

  offset(value) {
    this.offsetValue = value;
    return this;
  }

  toDescriptor() {
    return {
      wheres: this.wheres,
      orders: this.orders,
      limitValue: this.limitValue,
      offsetValue: this.offsetValue,
      ...(this.columns ? { columns: this.columns } : {}),
    };
  }

  async get() {
    const adapter = this.ModelClass.getAdapter();
    const rows = await adapter.query(this.ModelClass.getTable(), this.toDescriptor());
    if (this.eager.length > 0) await loadRelations(this.ModelClass, rows, this.eager);
    return rows;
  }

  // The rows one at a time, read `size` per query, so a table of any
  // length fits in memory:
  //   for await (const order of Order.where("status", "paid").each()) ...
  //   await saveXlsx("orders.xlsx", Order.query().each())
  // In the order of their id, continuing after the last one read, which
  // stays fast to the end of the table and doesn't skip or repeat a row
  // when others are added or deleted meanwhile. With an orderBy() pages
  // are read by offset, which has neither of those properties.
  async *each(size = 1000) {
    if (!Number.isInteger(size) || size < 1) throw new Error("each() needs a whole number of rows per query.");
    const byId = this.orders.length === 0 && this.offsetValue === undefined;
    const addId = this.columns !== undefined && !this.columns.includes("id");
    let left = this.limitValue ?? Infinity;
    let offset = this.offsetValue ?? 0;
    let lastId;
    while (left > 0) {
      const page = new QueryBuilder(this.ModelClass);
      page.wheres = [...this.wheres];
      page.orders = [...this.orders];
      if (!page.orders.some((order) => order.field === "id")) page.orders.push({ field: "id", direction: "ASC" });
      page.eager = this.eager;
      if (this.columns) page.columns = addId ? [...this.columns, "id"] : this.columns;
      const take = Math.min(size, left);
      page.limit(take);
      if (byId && lastId !== undefined) page.where("id", ">", lastId);
      if (!byId && offset > 0) page.offset(offset);
      const rows = await page.get();
      if (rows.length > 0) lastId = rows[rows.length - 1].id;
      for (const row of rows) {
        if (addId) delete row.id;
        yield row;
      }
      if (rows.length < take) return;
      left -= rows.length;
      offset += rows.length;
    }
  }

  async first() {
    const results = await this.limit(1).get();
    return results[0] ?? null;
  }

  // Counted by the database (SELECT COUNT(*)): the rows are never fetched.
  async count() {
    const adapter = this.ModelClass.getAdapter();
    if (typeof adapter.countQuery === "function") {
      return adapter.countQuery(this.ModelClass.getTable(), this.toDescriptor());
    }
    const rows = await this.get(); // an adapter without countQuery()
    return rows.length;
  }

  // pluck("email")        -> ["a@b.com", ...]
  // pluck("email", "id")  -> { 1: "a@b.com", ... }
  // Selects only the columns it returns.
  async pluck(column, keyColumn) {
    const previous = this.columns;
    this.columns = keyColumn === undefined ? [column] : [column, keyColumn];
    let rows;
    try {
      rows = await this.get();
    } finally {
      this.columns = previous;
    }
    if (keyColumn === undefined) {
      return rows.map((row) => row[column]);
    }
    return Object.fromEntries(rows.map((row) => [row[keyColumn], row[column]]));
  }

  // Deletes every matching row in one statement and resolves to how many.
  // Bulk: model observers don't run. Needs at least one where(), so a
  // missing condition can't empty the table.
  //   await Session.where("expires_at", "<", now).delete()
  async delete() {
    const adapter = this.ModelClass.getAdapter();
    return adapter.deleteQuery(this.ModelClass.getTable(), this.toDescriptor());
  }

  async exists() {
    const row = await this.first();
    return row !== null;
  }
}